//! macOS WKWebView navigation delegate and state sync for embedded browser tabs.
use super::{http_status_error, trace, update, BrowserState};
use block2::Block;
use objc2::{
    define_class, ffi, msg_send,
    rc::Retained,
    runtime::{AnyObject, NSObject, ProtocolObject, Sel},
    DefinedClass, MainThreadOnly,
};
use objc2_foundation::{MainThreadMarker, NSHTTPURLResponse, NSObjectProtocol};
use objc2_web_kit::{
    WKNavigationDelegate, WKNavigationResponse, WKNavigationResponsePolicy, WKWebView,
};
use std::{sync::mpsc, time::Duration};
use tauri::Manager;

struct HttpNavigationDelegateIvars {
    original: Retained<ProtocolObject<dyn WKNavigationDelegate>>,
    app: tauri::AppHandle,
    id: String,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = HttpNavigationDelegateIvars]
    struct HttpNavigationDelegate;

    unsafe impl NSObjectProtocol for HttpNavigationDelegate {}

    unsafe impl WKNavigationDelegate for HttpNavigationDelegate {
        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn navigation_response(
            &self,
            webview: &WKWebView,
            response: &WKNavigationResponse,
            handler: &Block<dyn Fn(WKNavigationResponsePolicy)>,
        ) {
            unsafe {
                if response.isForMainFrame() {
                    if let Ok(http) = response.response().downcast::<NSHTTPURLResponse>() {
                        if let Ok(status) = u16::try_from(http.statusCode()) {
                            update(&self.ivars().app, &self.ivars().id, |tab| {
                                tab.http_status = Some(status);
                                tab.error = http_status_error(status);
                            });
                        }
                    }
                }
                self.ivars()
                    .original
                    .webView_decidePolicyForNavigationResponse_decisionHandler(
                        webview, response, handler,
                    );
            }
        }
    }

    impl HttpNavigationDelegate {
        #[unsafe(method(respondsToSelector:))]
        fn responds_to_selector(&self, selector: Sel) -> bool {
            selector
                == objc2::sel!(webView:decidePolicyForNavigationResponse:decisionHandler:)
                || self.ivars().original.respondsToSelector(selector)
        }

        #[unsafe(method(forwardingTargetForSelector:))]
        fn forwarding_target_for_selector(&self, _selector: Sel) -> *mut AnyObject {
            Retained::as_ptr(&self.ivars().original).cast_mut().cast()
        }
    }
);

impl HttpNavigationDelegate {
    fn new(
        mtm: MainThreadMarker,
        original: Retained<ProtocolObject<dyn WKNavigationDelegate>>,
        app: tauri::AppHandle,
        id: String,
    ) -> Retained<Self> {
        let delegate =
            mtm.alloc::<Self>()
                .set_ivars(HttpNavigationDelegateIvars { original, app, id });
        unsafe { msg_send![super(delegate), init] }
    }
}

fn capture_http_status(
    webview: &WKWebView,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    unsafe {
        let original = webview
            .navigationDelegate()
            .ok_or("浏览器导航代理不存在，无法读取 HTTP 状态。")?;
        let mtm = MainThreadMarker::new().ok_or("浏览器导航代理必须在主线程安装。")?;
        let delegate = HttpNavigationDelegate::new(mtm, original, app, id);
        let protocol = ProtocolObject::from_ref(&*delegate);
        webview.setNavigationDelegate(Some(protocol));
        static ASSOCIATED_KEY: u8 = 0;
        ffi::objc_setAssociatedObject(
            webview as *const WKWebView as *mut AnyObject,
            (&raw const ASSOCIATED_KEY).cast(),
            Retained::as_ptr(&delegate) as *mut AnyObject,
            ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
        );
    }
    Ok(())
}

pub(super) fn install_macos(view: &tauri::Webview) -> Result<(), String> {
    let app = view.app_handle().clone();
    let id = view.label().to_owned();
    let capture_app = app.clone();
    let capture_id = id.clone();
    let (capture_tx, capture_rx) = mpsc::sync_channel(1);
    view.with_webview(move |native| unsafe {
        let webview = &*(native.inner() as *const WKWebView);
        let result = capture_http_status(webview, capture_app, capture_id);
        if let Err(error) = &result {
            trace(format!("HTTP status capture unavailable: {error}"));
        }
        let _ = capture_tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    capture_rx
        .recv_timeout(Duration::from_secs(2))
        .map_err(|_| "浏览器 HTTP 状态监测安装超时。".to_string())??;
    // Read WebKit state on its UI thread. The navigation wrapper above forwards
    // every unhandled selector to Wry's delegate so downloads, permissions and
    // page lifecycle handling remain intact.
    std::thread::spawn(move || loop {
        let Some(view) = app.get_webview(&id) else {
            break;
        };
        let app = app.clone();
        let id = id.clone();
        if view
            .with_webview(move |native| unsafe {
                let webview = &*(native.inner() as *const objc2_web_kit::WKWebView);
                let title = webview.title().map(|s| s.to_string()).unwrap_or_default();
                let loading = webview.isLoading();
                let back = webview.canGoBack();
                let forward = webview.canGoForward();
                let changed = app
                    .state::<BrowserState>()
                    .0
                    .lock()
                    .ok()
                    .and_then(|tabs| tabs.get(&id).cloned())
                    .is_some_and(|tab| {
                        tab.title != title
                            || tab.loading != loading
                            || tab.can_back != back
                            || tab.can_forward != forward
                    });
                if changed {
                    update(&app, &id, |tab| {
                        tab.title = title;
                        tab.loading = loading;
                        tab.can_back = back;
                        tab.can_forward = forward;
                    });
                }
            })
            .is_err()
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    });
    Ok(())
}
