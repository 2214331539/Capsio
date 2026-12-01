//! Remote native webviews have no application capabilities or application preload.
mod agent;
pub(crate) use agent::operate as agent_operation;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
#[cfg(target_os = "macos")]
use std::{sync::mpsc, time::Duration};
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    Emitter, Manager, WebviewUrl,
};
use tauri_plugin_opener::OpenerExt;
#[cfg(target_os = "macos")]
use {
    block2::Block,
    objc2::{
        define_class, ffi, msg_send,
        rc::Retained,
        runtime::{AnyObject, NSObject, ProtocolObject, Sel},
        DefinedClass, MainThreadOnly,
    },
    objc2_foundation::{MainThreadMarker, NSHTTPURLResponse, NSObjectProtocol},
    objc2_web_kit::{
        WKNavigationDelegate, WKNavigationResponse, WKNavigationResponsePolicy, WKWebView,
    },
};
fn trace(message: impl std::fmt::Display) {
    #[cfg(debug_assertions)]
    if let Some(report) = std::env::var_os("CAPSIO_NATIVE_REPORT") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(std::path::PathBuf::from(report).with_extension("trace"))
        {
            let _ = writeln!(f, "{message}");
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = message;
}

// WebView2 uses the OS proxy configuration by default (including PAC/bypass rules).
// An explicit override is opt-in (a proxy typed in Settings → Network, or CAPSIO_BROWSER_PROXY
// for testing); never flatten Windows per-protocol rules.
fn parse_proxy_url(raw: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(raw.trim()).ok().filter(|url| {
        matches!(url.scheme(), "http" | "socks5")
            && url.host_str().is_some()
            && url.port_or_known_default().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.path(), "" | "/")
            && url.query().is_none()
            && url.fragment().is_none()
    });
    url.ok_or_else(|| {
        "CAPSIO_BROWSER_PROXY 必须是无凭据的 http://host:port 或 socks5://host:port。".into()
    })
}
fn configure_browser_proxy<R: tauri::Runtime>(
    builder: WebviewBuilder<R>,
) -> Result<WebviewBuilder<R>, String> {
    match std::env::var("CAPSIO_BROWSER_PROXY") {
        Ok(raw) if !raw.trim().is_empty() => Ok(builder.proxy_url(parse_proxy_url(&raw)?)),
        _ => Ok(match crate::platform::network::browser() {
            Some(url) => builder.proxy_url(url),
            None => builder,
        }),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTab {
    pub id: String,
    pub project_id: String,
    pub owner: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_back: bool,
    pub can_forward: bool,
    pub http_status: Option<u16>,
    pub error: Option<String>,
    /// For a project file opened in the center (an HTML report): the folder its
    /// page may load from, so its scripts, styles and pictures work but nothing else does.
    #[serde(skip)]
    pub folder: Option<std::path::PathBuf>,
    /// Shown over the center, where there are no tabs: links that ask for a
    /// new window open in this one instead.
    #[serde(skip)]
    pub inline: bool,
}
#[derive(Default)]
pub struct BrowserState(pub Mutex<HashMap<String, BrowserTab>>);

/// What the address bar searches with and new tabs open (Settings → 浏览器):
/// id, search page, query parameter and home page.
const ENGINES: [(&str, &str, &str, &str); 3] = [
    (
        "google",
        "https://www.google.com/search",
        "q",
        "https://www.google.com",
    ),
    (
        "bing",
        "https://cn.bing.com/search",
        "q",
        "https://cn.bing.com",
    ),
    (
        "baidu",
        "https://www.baidu.com/s",
        "wd",
        "https://www.baidu.com",
    ),
];
/// The address the app gives for "the search engine's home page".
pub const HOME_ADDRESS: &str = "capsio:home";

/// The chosen search engine; Google unless Settings say otherwise.
pub(crate) fn search_engine(app: &tauri::AppHandle) -> &'static str {
    let chosen = app
        .state::<crate::AppState>()
        .storage
        .load()
        .ok()
        .flatten()
        .and_then(|data| {
            data["settings"]["browserSearch"]
                .as_str()
                .map(str::to_owned)
        });
    ENGINES
        .iter()
        .find(|engine| Some(engine.0) == chosen.as_deref())
        .unwrap_or(&ENGINES[0])
        .0
}

fn engine(id: &str) -> &'static (&'static str, &'static str, &'static str, &'static str) {
    ENGINES
        .iter()
        .find(|engine| engine.0 == id)
        .unwrap_or(&ENGINES[0])
}

fn search_url(engine_id: &str, query: &str) -> tauri::Url {
    let (_, page, key, _) = engine(engine_id);
    let mut url = tauri::Url::parse(page).expect("built-in search engine URL is valid");
    url.query_pairs_mut().append_pair(key, query);
    url
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
    visible: bool,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Request {
    Open {
        project_id: String,
    },
    OpenUrl {
        project_id: String,
        address: String,
        /// Shown over the center rather than as a literature tab.
        #[serde(default)]
        preview: bool,
    },
    /// A project file (an HTML report the assistant made) in a tab of its own.
    OpenFile {
        project_id: String,
        path: String,
    },
    Navigate {
        id: String,
        address: String,
    },
    Action {
        id: String,
        action: String,
    },
    Layout {
        id: String,
        bounds: Bounds,
    },
    Close {
        id: String,
    },
    HideAll,
    Snapshot,
    External {
        address: String,
    },
}

/// The page for what was typed in the address bar: an address, or a search
/// with `engine` (an `ENGINES` id).
pub fn resolve_address(raw: &str, engine_id: &str) -> Result<Option<tauri::Url>, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Ok(None);
    }
    // Tabs saved before the rename still say scientify:home.
    if text == HOME_ADDRESS || text == "scientify:home" {
        return Ok(Some(
            tauri::Url::parse(engine(engine_id).3).map_err(|e| e.to_string())?,
        ));
    }
    if text.len() > 8192 {
        return Err("地址过长。".into());
    }
    let lower = text.to_lowercase();
    if text.contains('\\') {
        return Err("仅允许 HTTP 或 HTTPS 网页。".into());
    }
    if [
        "site:",
        "intitle:",
        "inurl:",
        "filetype:",
        "author:",
        "doi:",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
    {
        return Ok(Some(search_url(engine_id, text)));
    }
    if [
        "file:",
        "javascript:",
        "data:",
        "tauri:",
        "asset:",
        "about:",
        "blob:",
    ]
    .iter()
    .any(|p| lower.starts_with(p))
    {
        return Err("仅允许 HTTP 或 HTTPS 网页。".into());
    }
    let url = if lower.starts_with("http://") || lower.starts_with("https://") {
        tauri::Url::parse(text).map_err(|_| "网页地址无效。")?
    } else if !text.chars().any(char::is_whitespace)
        && (text.split('/').next().unwrap_or("").contains('.')
            || lower.starts_with("localhost")
            || lower.starts_with("127.0.0.1")
            || lower.starts_with("[::1]"))
    {
        tauri::Url::parse(&format!(
            "{}://{text}",
            if lower.starts_with("localhost")
                || lower.starts_with("127.0.0.1")
                || lower.starts_with("[::1]")
            {
                "http"
            } else {
                "https"
            }
        ))
        .map_err(|_| "网页地址无效。")?
    } else {
        if text.split(':').next().is_some_and(|p| {
            text.contains(':') && !p.contains(' ') && p.chars().all(|c| c.is_ascii_alphabetic())
        }) {
            return Err("仅允许 HTTP 或 HTTPS 网页。".into());
        }
        search_url(engine_id, text)
    };
    if !allowed(&url) {
        return Err("该地址不允许在内嵌浏览器中打开。".into());
    }
    Ok(Some(url))
}
/// A local page of a project file tab may load files from its own folder only.
fn local_allowed(app: &tauri::AppHandle, id: &str, url: &tauri::Url) -> bool {
    if url.scheme() != "file" {
        return false;
    }
    let Ok(path) = url.to_file_path() else {
        return false;
    };
    app.state::<BrowserState>()
        .0
        .lock()
        .ok()
        .and_then(|tabs| tabs.get(id).and_then(|tab| tab.folder.clone()))
        .is_some_and(|folder| path.starts_with(folder))
}
pub fn allowed(url: &tauri::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && !url.host_str().is_some_and(|h| {
            ["tauri.localhost", "ipc.localhost", "asset.localhost"]
                .contains(&h.trim_end_matches('.'))
        })
        && !matches!(url.port(), Some(1420 | 1421))
}
fn http_status_error(status: u16) -> Option<String> {
    if status == 429 {
        return Some(
            "网站限制了当前访问（HTTP 429）。如页面要求验证，请在下方完成，或稍后重试。".into(),
        );
    }
    (status >= 400).then(|| format!("网站返回 HTTP {status}，详情见下方网页。"))
}
fn update(app: &tauri::AppHandle, id: &str, change: impl FnOnce(&mut BrowserTab)) {
    let state = app.state::<BrowserState>();
    let snapshot = {
        let Ok(mut tabs) = state.0.lock() else {
            return;
        };
        let Some(tab) = tabs.get_mut(id) else {
            return;
        };
        change(tab);
        tab.clone()
    };
    trace(format!(
        "state {} loading={} back={} title={} error={:?}",
        snapshot.url, snapshot.loading, snapshot.can_back, snapshot.title, snapshot.error
    ));
    let _ = app.emit_to(&snapshot.owner, "browser-changed", &snapshot);
}
pub(crate) fn get(app: &tauri::AppHandle, owner: &str, id: &str) -> Result<BrowserTab, String> {
    app.state::<BrowserState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .filter(|t| t.owner == owner)
        .cloned()
        .ok_or("网页标签不存在。".into())
}
fn owner_tabs(app: &tauri::AppHandle, owner: &str) -> Result<Vec<BrowserTab>, String> {
    Ok(app
        .state::<BrowserState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .values()
        .filter(|t| t.owner == owner)
        .cloned()
        .collect())
}
pub(crate) fn create_tab(
    app: &tauri::AppHandle,
    owner: &str,
    project: &str,
) -> Result<BrowserTab, String> {
    let state = app.state::<BrowserState>();
    let mut tabs = state.0.lock().map_err(|e| e.to_string())?;
    if tabs.values().filter(|t| t.owner == owner).count() >= 16 {
        return Err("最多同时打开 16 个网页标签。".into());
    }
    let tab = BrowserTab {
        id: format!("remote-{}", uuid::Uuid::new_v4()),
        project_id: project.into(),
        owner: owner.into(),
        url: String::new(),
        title: String::new(),
        loading: false,
        can_back: false,
        can_forward: false,
        http_status: None,
        error: None,
        folder: None,
        inline: false,
    };
    tabs.insert(tab.id.clone(), tab.clone());
    Ok(tab)
}
pub(crate) fn navigate(
    app: &tauri::AppHandle,
    tab: &BrowserTab,
    url: tauri::Url,
) -> Result<(), String> {
    if let Some(view) = app.get_webview(&tab.id) {
        update(app, &tab.id, |t| {
            t.loading = true;
            t.http_status = None;
            t.error = None;
        });
        return view.navigate(url).map_err(|e| e.to_string());
    }
    let window = app.get_window(&tab.owner).ok_or("工作区窗口不存在")?;
    let owner = tab.owner.clone();
    let project = tab.project_id.clone();
    let a = app.clone();
    let new_app = app.clone();
    let id = tab.id.clone();
    let opener = tab.id.clone();
    let profile = app
        .state::<crate::AppState>()
        .storage
        .directory()
        .parent()
        .ok_or("数据目录无效")?
        .join("browser-profile");
    // Fail closed: remote pages load only once Windows has accepted the request
    // filters that keep them away from app-owned origins.
    let protected = Arc::new(AtomicBool::new(!cfg!(windows)));
    let ready = protected.clone();
    let builder = configure_browser_proxy(crate::platform::webview_profile::browser(
        WebviewBuilder::new(
            &tab.id,
            WebviewUrl::External(tauri::Url::parse("about:blank").map_err(|e| e.to_string())?),
        ),
        profile,
    )?)?
    .on_navigation(move |url| {
        if url.as_str() == "about:blank" {
            return true;
        }
        let blocked = if !ready.load(Ordering::Acquire) {
            Some("网页保护未能启用，已停止加载。")
        } else if !allowed(url) && !local_allowed(&a, &id, url) {
            Some("已阻止非网页或应用内部地址。")
        } else {
            None
        };
        if let Some(reason) = blocked {
            update(&a, &id, |t| {
                t.loading = false;
                t.error = Some(reason.into());
            });
            return false;
        }
        update(&a, &id, |t| {
            t.url = url.to_string();
            t.loading = true;
            t.http_status = None;
            t.error = None;
        });
        true
    })
    .on_document_title_changed(|view, title| {
        update(view.app_handle(), view.label(), |t| t.title = title)
    })
    .on_page_load(|view, event| {
        trace(format!("page {:?} {}", event.event(), event.url()));
        if allowed(event.url()) || local_allowed(view.app_handle(), view.label(), event.url()) {
            update(view.app_handle(), view.label(), |t| {
                t.url = event.url().to_string();
                t.loading = matches!(event.event(), tauri::webview::PageLoadEvent::Started);
            });
        }
    })
    .on_new_window(move |url, _| {
        if allowed(&url) {
            let a = new_app.clone();
            let owner = owner.clone();
            let project = project.clone();
            let opener = opener.clone();
            tauri::async_runtime::spawn(async move {
                // Over the center there is no tab strip to show a new tab in.
                let inline = a
                    .state::<BrowserState>()
                    .0
                    .lock()
                    .ok()
                    .and_then(|tabs| tabs.get(&opener).map(|t| t.inline))
                    .unwrap_or(false);
                if inline {
                    if let Ok(tab) = get(&a, &owner, &opener) {
                        let _ = navigate(&a, &tab, url);
                    }
                } else if let Ok(tab) = create_tab(&a, &owner, &project) {
                    let _ = navigate(&a, &tab, url);
                    let _ = a.emit_to(&owner, "browser-created", tab);
                }
            });
        }
        NewWindowResponse::Deny
    })
    .on_download(move |view, event| {
        match event {
            tauri::webview::DownloadEvent::Requested { url, destination } => {
                if !allowed(&url) {
                    return false;
                }
                let app = view.app_handle();
                let Ok(tab) = get(app, view.window().label(), view.label()) else {
                    return false;
                };
                let mut dialog = rfd::FileDialog::new()
                    .set_parent(&view.window())
                    .set_file_name(
                        destination
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy(),
                    );
                if let Ok(Some(root)) = app
                    .state::<crate::literature::library::LibraryState>()
                    .service
                    .root(&tab.project_id)
                {
                    dialog = dialog.set_directory(root);
                }
                // rfd's Windows save dialog is native; no web content chooses the destination.
                if let Some(path) = dialog.save_file() {
                    *destination = path;
                    return true;
                }
                false
            }
            tauri::webview::DownloadEvent::Finished { success, .. } => {
                if let Ok(tab) = get(view.app_handle(), view.window().label(), view.label()) {
                    let _ = view.app_handle().emit_to(
                        &tab.owner,
                        "library-changed",
                        serde_json::json!({"projectId":tab.project_id}),
                    );
                    update(view.app_handle(), &tab.id, |t| {
                        t.loading = false;
                        t.error = if success {
                            None
                        } else {
                            Some("下载未完成。".into())
                        };
                    });
                }
                true
            }
            _ => false,
        }
    });
    let view = window
        .add_child(
            builder,
            tauri::LogicalPosition::new(0., 0.),
            tauri::LogicalSize::new(1., 1.),
        )
        .map_err(|e| e.to_string())?;
    view.hide().map_err(|e| e.to_string())?;
    update(app, &tab.id, |t| {
        t.url = url.to_string();
        t.loading = true;
        t.http_status = None;
    });
    #[cfg(windows)]
    install_native(&view, protected)?;
    #[cfg(target_os = "macos")]
    install_macos(&view)?;
    view.navigate(url).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
struct HttpNavigationDelegateIvars {
    original: Retained<ProtocolObject<dyn WKNavigationDelegate>>,
    app: tauri::AppHandle,
    id: String,
}

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "macos")]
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

#[cfg(target_os = "macos")]
fn install_macos(view: &tauri::Webview) -> Result<(), String> {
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

pub(crate) fn perform_action(view: &tauri::Webview, action: &str) -> Result<(), String> {
    if action == "reload" {
        return view.reload().map_err(|e| e.to_string());
    }
    if !["back", "forward", "stop"].contains(&action) {
        return Err("无效的浏览器操作。".into());
    }
    let action = action.to_owned();
    #[cfg(windows)]
    return view
        .with_webview(move |native| unsafe {
            if let Ok(core) = native.controller().CoreWebView2() {
                let _ = match action.as_str() {
                    "back" => core.GoBack(),
                    "forward" => core.GoForward(),
                    _ => core.Stop(),
                };
            }
        })
        .map_err(|e| e.to_string());
    #[cfg(target_os = "macos")]
    return view
        .with_webview(move |native| unsafe {
            let webview = &*(native.inner() as *const objc2_web_kit::WKWebView);
            match action.as_str() {
                "back" => {
                    let _ = webview.goBack();
                }
                "forward" => {
                    let _ = webview.goForward();
                }
                _ => webview.stopLoading(),
            }
        })
        .map_err(|e| e.to_string());
    #[cfg(not(any(windows, target_os = "macos")))]
    Err(format!("当前平台不支持浏览器操作：{action}"))
}

#[cfg(windows)]
fn install_native(view: &tauri::Webview, protected: Arc<AtomicBool>) -> Result<(), String> {
    use std::{cell::Cell, rc::Rc};
    use webview2_com::{
        HistoryChangedEventHandler, Microsoft::Web::WebView2::Win32::*,
        NavigationCompletedEventHandler, NavigationStartingEventHandler,
        PermissionRequestedEventHandler, WebResourceRequestedEventHandler,
    };
    use windows::{
        core::{w, Interface, BOOL, PWSTR},
        Win32::System::Com::CoTaskMemFree,
    };
    let a = view.app_handle().clone();
    let id = view.label().to_string();
    view.with_webview(move |native| unsafe {
        trace("install native handlers");
        let Ok(core) = native.controller().CoreWebView2() else {
            return;
        };
        let environment = native.environment();
        let mut secured = true;
        // Remote pages have no app capabilities. Also deny app-owned resource origins.
        for pattern in [
            w!("https://tauri.localhost/*"),
            w!("http://tauri.localhost/*"),
            w!("https://ipc.localhost/*"),
            w!("http://ipc.localhost/*"),
            w!("https://asset.localhost/*"),
            w!("http://asset.localhost/*"),
            w!("http://localhost:1420/*"),
            w!("https://localhost:1420/*"),
            w!("http://localhost:1421/*"),
            w!("https://localhost:1421/*"),
        ] {
            secured &= core
                .AddWebResourceRequestedFilter(pattern, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)
                .is_ok();
        }
        secured &= core
            .add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let request = args.Request()?;
                        let mut raw = PWSTR::null();
                        request.Uri(&mut raw)?;
                        let value = raw.to_string().unwrap_or_default();
                        CoTaskMemFree(Some(raw.0.cast()));
                        if let Ok(url) = tauri::Url::parse(&value) {
                            trace(format!("blocked web resource {}", url));
                            if !allowed(&url) && !matches!(url.scheme(), "data" | "blob") {
                                let response = environment.CreateWebResourceResponse(
                                    None::<&windows::Win32::System::Com::IStream>,
                                    403,
                                    w!("Forbidden"),
                                    w!("Content-Type: text/plain"),
                                )?;
                                args.SetResponse(&response)?;
                            }
                        }
                    }
                    Ok(())
                })),
                &mut 0,
            )
            .is_ok();
        secured &= core
            .add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                    }
                    Ok(())
                })),
                &mut 0,
            )
            .is_ok();
        protected.store(secured, Ordering::Release);
        if !secured {
            trace("browser protection unavailable; remote navigation stays blocked");
        }
        let app = a.clone();
        let label = id.clone();
        let navigation = Rc::new(Cell::new(0u64));
        let starting = navigation.clone();
        let _ = core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut id = 0;
                    args.NavigationId(&mut id)?;
                    starting.set(id);
                }
                update(&app, &label, |t| {
                    t.loading = true;
                    t.error = None;
                });
                Ok(())
            })),
            &mut 0,
        );
        let app = a.clone();
        let label = id.clone();
        let _ = core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut id = 0;
                    args.NavigationId(&mut id)?;
                    if id != navigation.get() {
                        return Ok(()); // A replaced navigation must not overwrite the new page.
                    }
                    let mut ok = BOOL(0);
                    args.IsSuccess(&mut ok)?;
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                    args.WebErrorStatus(&mut status)?;
                    let mut http = 0;
                    if let Ok(details) = args.cast::<ICoreWebView2NavigationCompletedEventArgs2>() {
                        let _ = details.HttpStatusCode(&mut http);
                    }
                    trace(format!(
                        "navigation completed success={} status={} http={} id={}",
                        ok.as_bool(),
                        status.0,
                        http,
                        label
                    ));
                    update(&app, &label, |t| {
                        t.loading = false;
                        t.http_status = u16::try_from(http).ok().filter(|status| *status >= 100);
                        t.error = navigation_error(ok.as_bool(), status, http);
                    });
                }
                Ok(())
            })),
            &mut 0,
        );
        let _ = core.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(core) = sender {
                    let (mut back, mut forward) = (BOOL(0), BOOL(0));
                    core.CanGoBack(&mut back)?;
                    core.CanGoForward(&mut forward)?;
                    let mut source = PWSTR::null();
                    core.Source(&mut source)?;
                    let url = source.to_string().unwrap_or_default();
                    CoTaskMemFree(Some(source.0.cast()));
                    update(&a, &id, |t| {
                        t.can_back = back.as_bool();
                        t.can_forward = forward.as_bool();
                        if let Ok(u) = tauri::Url::parse(&url) {
                            if allowed(&u) {
                                t.url = url;
                            }
                        }
                    });
                }
                Ok(())
            })),
            &mut 0,
        );
    })
    .map_err(|e| e.to_string())
}
#[cfg(windows)]
fn navigation_error(
    success: bool,
    status: webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_ERROR_STATUS,
    http: i32,
) -> Option<String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    if status == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
        return None;
    }
    // HTTP errors still carry a useful page, including Google's verification form.
    if let Some(error) = u16::try_from(http).ok().and_then(http_status_error) {
        return Some(error);
    }
    if success {
        return None;
    }
    let reason = match status {
        COREWEBVIEW2_WEB_ERROR_STATUS_VALID_PROXY_AUTHENTICATION_REQUIRED => {
            "代理需要身份验证，请检查系统代理设置。"
        }
        COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED => {
            "无法解析网站地址，请检查网络、DNS 或系统代理。"
        }
        COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
        | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET
        | COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT
        | COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED => {
            "网页连接失败，请检查网络和系统代理是否可用。"
        }
        COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_COMMON_NAME_IS_INCORRECT
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_EXPIRED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CLIENT_CERTIFICATE_CONTAINS_ERRORS
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_REVOKED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID => {
            "网站证书验证失败，请检查系统时间和代理证书。"
        }
        _ => {
            return Some(format!(
                "网页加载失败（WebView2 {code}），可刷新或在系统浏览器打开。",
                code = status.0
            ))
        }
    };
    Some(reason.into())
}
pub fn close_owner(app: &tauri::AppHandle, owner: &str) {
    let ids: Vec<_> = app
        .state::<BrowserState>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|t| t.owner == owner)
        .map(|t| t.id.clone())
        .collect();
    for id in ids {
        if let Some(view) = app.get_webview(&id) {
            let _ = view.close();
        }
        app.state::<BrowserState>()
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }
}
#[tauri::command]
pub async fn browser_command(
    app: tauri::AppHandle,
    view: tauri::Webview,
    request: Request,
) -> Result<serde_json::Value, String> {
    crate::ipc::trusted(&view)?;
    let owner = view.window().label().to_string();
    match request {
        Request::Open { project_id } => {
            let tab = create_tab(&app, &owner, &project_id)?;
            serde_json::to_value(tab).map_err(|e| e.to_string())
        }
        Request::OpenFile { project_id, path } => {
            let state = app.state::<crate::AppState>();
            let file =
                crate::research::project_file(&state.storage, &state.files, &project_id, &path)?
                    .ok_or("只能打开项目文件夹里的文件。")?;
            let url = tauri::Url::from_file_path(&file).map_err(|_| "文件路径无效。")?;
            let tab = create_tab(&app, &owner, &project_id)?;
            update(&app, &tab.id, |t| {
                t.folder = file.parent().map(std::path::Path::to_path_buf);
                t.url = url.to_string();
            });
            let tab = get(&app, &owner, &tab.id)?;
            navigate(&app, &tab, url)?;
            Ok(serde_json::to_value(get(&app, &owner, &tab.id)?).map_err(|e| e.to_string())?)
        }
        Request::OpenUrl {
            project_id,
            address,
            preview,
        } => {
            let data = app
                .state::<crate::AppState>()
                .storage
                .load()?
                .ok_or("请先保存项目。")?;
            if !data["projects"]
                .as_array()
                .is_some_and(|projects| projects.iter().any(|p| p["id"] == project_id))
            {
                return Err("项目不存在。".into());
            }
            let url = tauri::Url::parse(&address).map_err(|e| e.to_string())?;
            if !allowed(&url) {
                return Err("仅允许 HTTP 或 HTTPS 网页。".into());
            }
            let existing = owner_tabs(&app, &owner)?
                .into_iter()
                .find(|t| t.project_id == project_id && t.url == url.as_str());
            let tab = if let Some(tab) = existing {
                tab
            } else {
                let tab = create_tab(&app, &owner, &project_id)?;
                navigate(&app, &tab, url)?;
                tab
            };
            if preview {
                update(&app, &tab.id, |t| t.inline = true);
            }
            let current = get(&app, &owner, &tab.id)?;
            app.emit_to(&owner, "browser-created", &current)
                .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(current).map_err(|e| e.to_string())?)
        }
        Request::Navigate { id, address } => {
            let tab = get(&app, &owner, &id)?;
            if let Some(url) = resolve_address(&address, search_engine(&app))? {
                navigate(&app, &tab, url)?;
            }
            serde_json::to_value(get(&app, &owner, &id)?).map_err(|e| e.to_string())
        }
        Request::Snapshot => serde_json::to_value(
            app.state::<BrowserState>()
                .0
                .lock()
                .map_err(|e| e.to_string())?
                .values()
                .filter(|t| t.owner == owner)
                .cloned()
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string()),
        Request::HideAll => {
            for tab in owner_tabs(&app, &owner)? {
                if let Some(v) = app.get_webview(&tab.id) {
                    v.hide().map_err(|e| e.to_string())?;
                }
            }
            Ok(serde_json::Value::Null)
        }
        Request::Close { id } => {
            get(&app, &owner, &id)?;
            if let Some(v) = app.get_webview(&id) {
                v.close().map_err(|e| e.to_string())?;
            }
            app.state::<BrowserState>()
                .0
                .lock()
                .map_err(|e| e.to_string())?
                .remove(&id);
            Ok(serde_json::Value::Null)
        }
        Request::Layout { id, bounds } => {
            get(&app, &owner, &id)?;
            for tab in owner_tabs(&app, &owner)?.into_iter().filter(|t| t.id != id) {
                if let Some(v) = app.get_webview(&tab.id) {
                    let _ = v.hide();
                }
            }
            if let Some(v) = app.get_webview(&id) {
                let window = view.window();
                let scale = window.scale_factor().map_err(|e| e.to_string())?;
                let size = window
                    .inner_size()
                    .map_err(|e| e.to_string())?
                    .to_logical::<f64>(scale);
                if !bounds.visible
                    || ![
                        bounds.x,
                        bounds.y,
                        bounds.width,
                        bounds.height,
                        bounds.viewport_width,
                        bounds.viewport_height,
                    ]
                    .iter()
                    .all(|n| n.is_finite())
                    || bounds.width < 10.
                    || bounds.height < 10.
                    || bounds.viewport_width < 1.
                    || bounds.viewport_height < 1.
                {
                    v.hide().map_err(|e| e.to_string())?;
                } else {
                    // CSS pixels may differ from native logical pixels after WebView zoom.
                    let sx = size.width / bounds.viewport_width;
                    let sy = size.height / bounds.viewport_height;
                    let x = (bounds.x.max(48.) * sx).min(size.width);
                    let y = (bounds.y.max(44.) * sy).min(size.height);
                    let w = (bounds.width * sx).min(size.width - x).max(1.);
                    let h = (bounds.height * sy).min(size.height - y - 24. * sy).max(1.);
                    v.set_bounds(tauri::Rect {
                        position: tauri::LogicalPosition::new(x, y).into(),
                        size: tauri::LogicalSize::new(w, h).into(),
                    })
                    .map_err(|e| e.to_string())?;
                    v.show().map_err(|e| e.to_string())?;
                }
            }
            Ok(serde_json::Value::Null)
        }
        Request::External { address } => {
            let url = resolve_address(&address, search_engine(&app))?.ok_or("请输入网址。")?;
            app.opener()
                .open_url(url.as_str(), None::<String>)
                .map_err(|e| e.to_string())?;
            Ok(serde_json::Value::Null)
        }
        Request::Action { id, action } => {
            get(&app, &owner, &id)?;
            let v = app.get_webview(&id).ok_or("网页尚未打开。")?;
            perform_action(&v, &action)?;
            Ok(serde_json::Value::Null)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addresses_and_internal_boundaries() {
        let host = |raw: &str, engine: &str| {
            resolve_address(raw, engine)
                .unwrap()
                .unwrap()
                .host_str()
                .map(str::to_owned)
        };
        assert_eq!(
            host("continual learning", "google").as_deref(),
            Some("www.google.com")
        );
        assert_eq!(
            host("continual learning", "bing").as_deref(),
            Some("cn.bing.com")
        );
        assert_eq!(
            host(HOME_ADDRESS, "baidu").as_deref(),
            Some("www.baidu.com")
        );
        // An unknown choice falls back to Google.
        assert_eq!(
            host(HOME_ADDRESS, "other").as_deref(),
            Some("www.google.com")
        );
        let baidu = resolve_address("持续学习", "baidu").unwrap().unwrap();
        assert_eq!(
            baidu.query_pairs().find(|(k, _)| k == "wd").unwrap().1,
            "持续学习"
        );
        for query in ["continual learning", "site:arxiv.org 持续学习"] {
            let url = resolve_address(query, "google").unwrap().unwrap();
            assert_eq!(url.path(), "/search");
            assert_eq!(
                url.query_pairs().find(|(key, _)| key == "q").unwrap().1,
                query
            );
        }
        assert_eq!(
            resolve_address("localhost:8765/test", "google")
                .unwrap()
                .unwrap()
                .scheme(),
            "http"
        );
        assert_eq!(
            resolve_address("example.com", "google")
                .unwrap()
                .unwrap()
                .scheme(),
            "https"
        );
        for bad in [
            "file:///C:/secret",
            "javascript:alert(1)",
            "data:text/html,test",
            "http://ipc.localhost/",
            "http://localhost:1420/",
            "https://user:secret@example.com/",
        ] {
            assert!(resolve_address(bad, "google").is_err(), "{bad}");
        }
        assert!(resolve_address(" ", "google").unwrap().is_none());
    }

    #[test]
    fn validates_explicit_proxy_without_overriding_system_by_default() {
        assert_eq!(
            parse_proxy_url("http://127.0.0.1:80").unwrap().scheme(),
            "http"
        );
        assert_eq!(
            parse_proxy_url("socks5://127.0.0.1:1080").unwrap().scheme(),
            "socks5"
        );
        for invalid in [
            "http=localhost:1234;https=localhost:5678",
            "localhost:1234",
            "http://user:pass@localhost:1234",
            "http://localhost:1234/path",
            "http://localhost:1234?x",
            "https://localhost:1234",
        ] {
            assert!(parse_proxy_url(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn maps_http_failures_without_hiding_the_verification_page() {
        assert!(http_status_error(429).unwrap().contains("HTTP 429"));
        assert!(http_status_error(403).unwrap().contains("HTTP 403"));
        assert!(http_status_error(200).is_none());
        assert!(http_status_error(399).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn distinguishes_http_verification_from_connection_failure_and_cancellation() {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        assert!(navigation_error(
            false,
            COREWEBVIEW2_WEB_ERROR_STATUS_ERROR_HTTP_INVALID_SERVER_RESPONSE,
            429
        )
        .unwrap()
        .contains("HTTP 429"));
        assert!(navigation_error(
            false,
            COREWEBVIEW2_WEB_ERROR_STATUS_ERROR_HTTP_INVALID_SERVER_RESPONSE,
            403
        )
        .unwrap()
        .contains("HTTP 403"));
        assert!(
            navigation_error(false, COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT, 0)
                .unwrap()
                .contains("连接失败")
        );
        assert!(navigation_error(
            false,
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID,
            0
        )
        .unwrap()
        .contains("证书"));
        assert!(navigation_error(
            false,
            COREWEBVIEW2_WEB_ERROR_STATUS_VALID_PROXY_AUTHENTICATION_REQUIRED,
            0
        )
        .unwrap()
        .contains("代理需要身份验证"));
        assert!(
            navigation_error(false, COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED, 0).is_none()
        );
        assert!(navigation_error(true, COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN, 200).is_none());
    }
}
