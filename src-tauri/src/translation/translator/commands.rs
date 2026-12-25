//! Tauri IPC commands for full-text paper translation status, export, and controls.
use super::*;

/// `status` for a paper, with this device's failures on it.
fn status_of<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    target: &Path,
    fingerprint: &str,
) -> Status {
    let failures = load_local(app)
        .failures
        .get(fingerprint)
        .copied()
        .unwrap_or(0);
    status(
        &app.state::<TranslatorState>(),
        target,
        fingerprint,
        failures,
    )
}

fn paths<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    project: &str,
    paper: &str,
) -> Result<(PathBuf, PathBuf, String), String> {
    app.state::<LibraryState>()
        .service
        .translation_paths(project, paper)
}

#[tauri::command]
pub async fn translation_status<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    let (_, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    Ok(status_of(&app, &target, &fingerprint))
}

fn target_lang_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> String {
    app.state::<AppState>()
        .storage
        .load()
        .ok()
        .flatten()
        .map(|data| resolve_target_lang(&data))
        .unwrap_or_else(|| "zh-CN".to_string())
}

/// Someone opened the paper in translation: translate it next unless it is done or
/// another device is translating it.
#[tauri::command]
pub async fn translation_open<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    let (source, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    let translator = app.state::<TranslatorState>();
    if !target.is_file()
        && crate::collaboration::permissions::require_write(
            &app.state::<AppState>().storage,
            &project_id,
            "library",
        )
        .is_ok()
    {
        let job = Job {
            project: project_id.clone(),
            fingerprint: fingerprint.clone(),
            source,
            target: target.clone(),
            ignore_cache: false,
            target_lang: target_lang_of(&app),
        };
        let fresh = translator
            .inner
            .lock()
            .map_err(|e| e.to_string())?
            .prioritize_wanted_with_job(fingerprint.clone(), Some(job));
        if fresh {
            wake(&app);
        }
    }
    Ok(status_of(&app, &target, &fingerprint))
}

/// Translate a finished paper again, next. When `ignore_cache` is false (default), local
/// paragraph cache is reused to fill missing passages cheaply; when true, every paragraph
/// is translated from scratch. The old PDF is set aside and restored if retranslation fails.
#[tauri::command]
pub async fn translation_retranslate<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
    ignore_cache: Option<bool>,
) -> Result<Status, String> {
    trusted(&view)?;
    crate::collaboration::permissions::require_write(
        &app.state::<AppState>().storage,
        &project_id,
        "library",
    )?;
    let (source, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    if target.is_file() {
        move_file(&target, &replaced(&base(&app), &fingerprint))
            .map_err(|e| format!("无法重新翻译：{e}"))?;
    }
    let mut local = load_local(&app);
    if local.failures.remove(&fingerprint).is_some() {
        save_local(&app, &local);
    }
    let job = Job {
        project: project_id.clone(),
        fingerprint: fingerprint.clone(),
        source,
        target: target.clone(),
        ignore_cache: ignore_cache.unwrap_or(false),
        target_lang: target_lang_of(&app),
    };
    let translator = app.state::<TranslatorState>();
    translator
        .inner
        .lock()
        .map_err(|e| e.to_string())?
        .prioritize_wanted_with_job(fingerprint.clone(), Some(job));
    wake(&app);
    Ok(status_of(&app, &target, &fingerprint))
}

/// The translated PDF's bytes.
#[tauri::command]
pub async fn translation_pdf<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<tauri::ipc::Response, String> {
    trusted(&view)?;
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || {
        service
            .translation_bytes(&project_id, &paper_id)
            .map(tauri::ipc::Response::new)
    })
    .await
}

/// Ends a pause now, after the user fixed what stopped it (a model, a network, quota).
#[tauri::command]
pub async fn translation_resume<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    let (source, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    let job = Job {
        project: project_id.clone(),
        fingerprint: fingerprint.clone(),
        source,
        target: target.clone(),
        ignore_cache: false,
        target_lang: target_lang_of(&app),
    };
    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
        inner.paused_until = None;
        inner.pause_reason = None;
        inner.official_fallback = None;
        inner.prioritize_wanted_with_job(fingerprint.clone(), Some(job));
    }
    wake(&app);
    Ok(status_of(&app, &target, &fingerprint))
}

/// Saves a copy of the translated PDF where the user picks. False when they cancel.
#[tauri::command]
pub async fn translation_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
    name: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    trusted(&view)?;
    let (_, target, _) = paths(&app, &project_id, &paper_id)?;
    if !target.is_file() {
        return Err("译文还没有生成。".into());
    }
    let stem: String = name
        .chars()
        .map(|c| {
            if r#"<>:"/\|?*"#.contains(c) || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(120)
        .collect();
    let stem = if stem.is_empty() {
        "译文".into()
    } else {
        stem
    };
    crate::ipc::blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(format!("{stem}.pdf"))
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        std::fs::copy(&target, path).map_err(|e| format!("无法导出译文：{e}"))?;
        Ok(true)
    })
    .await
}

/// Shows the translated PDF in the system file manager.
#[tauri::command]
pub async fn translation_reveal<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    trusted(&view)?;
    let (_, target, _) = paths(&app, &project_id, &paper_id)?;
    if !target.is_file() {
        return Err("译文还没有生成。".into());
    }
    app.opener()
        .reveal_item_in_dir(target)
        .map_err(|e| e.to_string())
}
