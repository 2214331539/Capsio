//! What the commands share: who may call them, and how their blocking work leaves the async
//! runtime.

/// Commands answer only the main window; pages opened in other webviews can't call the app.
pub fn trusted<R: tauri::Runtime>(view: &tauri::Webview<R>) -> Result<(), String> {
    if view.label() == "main" {
        Ok(())
    } else {
        Err("网页不能调用应用接口。".into())
    }
}

/// Runs work that touches files, processes or the network off the async runtime.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}
