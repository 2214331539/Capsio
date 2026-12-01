//! Windows WebView2 security filters and navigation hooks for embedded browser tabs.
use super::{allowed, http_status_error, trace, update};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::Manager;

pub(super) fn install_native(
    view: &tauri::Webview,
    protected: Arc<AtomicBool>,
) -> Result<(), String> {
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
pub(super) fn navigation_error(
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
