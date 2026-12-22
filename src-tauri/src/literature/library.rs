use crate::ipc::trusted;
use crate::AppState;
use capsio_core::library::{Binding, LocalLibrary, Note, Operation, Scan};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

pub struct LibraryState {
    pub service: Arc<LocalLibrary>,
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
}
impl LibraryState {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            service: Arc::new(LocalLibrary::new(directory)),
            watchers: Mutex::new(HashMap::new()),
        }
    }
}
pub(crate) fn project(state: &AppState, id: &str) -> Result<(), String> {
    let data = state.storage.load()?.ok_or("请先保存项目。")?;
    if data["projects"]
        .as_array()
        .is_some_and(|ps| ps.iter().any(|p| p["id"].as_str() == Some(id)))
    {
        Ok(())
    } else {
        Err("项目不存在。".into())
    }
}
pub fn watch<R: tauri::Runtime>(app: &tauri::AppHandle<R>, project_id: &str) -> Result<(), String> {
    let state = app.state::<LibraryState>();
    let mut watchers = state.watchers.lock().map_err(|e| e.to_string())?;
    watchers.remove(project_id);
    let Some(root) = state.service.root(project_id)? else {
        return Ok(());
    };
    let app = app.clone();
    let project = project_id.to_string();
    let service = state.service.clone();
    let last = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
    let mut watcher=notify::recommended_watcher(move |event:Result<notify::Event,notify::Error>|{
        if let Ok(event)=&event {if event.paths.iter().all(|p|p.components().any(|c|c.as_os_str()==".scientify")){return;}service.invalidate_fingerprints(&event.paths);}
        // Coalesce bursts with one trailing event; no busy-loop polling of the file system.
        let mut last=last.lock().unwrap_or_else(|e|e.into_inner());if last.elapsed()<Duration::from_millis(250){return;}*last=Instant::now();
        let app=app.clone();let project=project.clone();std::thread::spawn(move||{std::thread::sleep(Duration::from_millis(300));let _=app.emit("library-changed",serde_json::json!({"projectId":project,"error":event.err().map(|e|e.to_string())}));crate::translation::translator::wake(&app);});
    }).map_err(|e|e.to_string())?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    watchers.insert(project_id.into(), watcher);
    Ok(())
}
#[tauri::command]
pub async fn library_choose(
    app: tauri::AppHandle,
    view: tauri::Webview,
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Option<Scan>, String> {
    trusted(&view)?;
    project(&state, &project_id)?;
    let service = app.state::<LibraryState>().service.clone();
    let a = app.clone();
    let id = project_id.clone();
    let (storage, files) = (state.storage.clone(), state.files.clone());
    let result = crate::ipc::blocking(move || {
        let Some(file) = a.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let folder = file.into_path().map_err(|e| e.to_string())?;
        // Papers stay apart from code, manuscripts and what the AI makes.
        crate::research::check_literature(&storage, &files, &id, &folder)?;
        a.state::<crate::agent::AgentState>()
            .protect(None, None, Some(&id))?;
        service.mount(&id, &folder).map(Some)
    })
    .await?;
    if result.is_some() {
        watch(&app, &project_id)?;
    }
    Ok(result)
}
#[tauri::command]
pub async fn library_command<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    state: State<'_, AppState>,
    project_id: String,
    operation: Operation,
) -> Result<Scan, String> {
    trusted(&view)?;
    project(&state, &project_id)?;
    let service = app.state::<LibraryState>().service.clone();
    let id = project_id.clone();
    if !matches!(&operation, Operation::Scan | Operation::Open { .. }) {
        crate::collaboration::permissions::require_write(&state.storage, &project_id, "library")?;
    }
    let result = crate::ipc::blocking(move || {
        let _lease = if matches!(&operation, Operation::Scan | Operation::Open { .. }) {
            None
        } else {
            service
                .root(&id)?
                .map(|root| crate::code::Lease::mutation(&root))
                .transpose()?
        };
        service.operate(&id, operation)
    })
    .await?;
    if !app
        .state::<LibraryState>()
        .watchers
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(&project_id)
        || result.root.is_none()
    {
        watch(&app, &project_id)?;
    }
    Ok(result)
}
#[tauri::command]
pub async fn library_open(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    path: String,
) -> Result<Binding, String> {
    trusted(&view)?;
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || service.open(&project_id, &path)).await
}
#[tauri::command]
pub async fn library_pdf(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    trusted(&view)?;
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || service.pdf(&project_id, &id).map(tauri::ipc::Response::new)).await
}
#[tauri::command]
pub async fn library_read_file(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    path: String,
) -> Result<capsio_core::research::FileContent, String> {
    trusted(&view)?;
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || service.read_file(&project_id, &path)).await
}
/// A paper's record (reference and highlights); with `record`, saves it.
#[tauri::command]
pub async fn library_record<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    id: String,
    record: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    trusted(&view)?;
    if record.is_some() {
        crate::collaboration::permissions::require_write(
            &app.state::<AppState>().storage,
            &project_id,
            "library",
        )?;
    }
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || match record {
        Some(record) => {
            let root = service.root(&project_id)?.ok_or("请先打开文献文件夹。")?;
            let _lease = crate::code::Lease::write(&root)?;
            service.save_record(&project_id, &id, &record)?;
            Ok(record)
        }
        None => service.record(&project_id, &id),
    })
    .await
}
/// What the library knows about its papers, by fingerprint, for the table.
#[tauri::command]
pub async fn library_references<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
) -> Result<std::collections::BTreeMap<String, serde_json::Value>, String> {
    trusted(&view)?;
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || service.references(&project_id)).await
}
#[tauri::command]
pub async fn library_note<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    id: String,
    content: Option<String>,
    revision: Option<String>,
    copy: Option<String>,
) -> Result<Note, String> {
    trusted(&view)?;
    if content.is_some() {
        crate::collaboration::permissions::require_write(
            &app.state::<AppState>().storage,
            &project_id,
            "library",
        )?;
    }
    let service = app.state::<LibraryState>().service.clone();
    crate::ipc::blocking(move || match content {
        Some(content) => {
            let root = service.root(&project_id)?.ok_or("请先打开文献文件夹。")?;
            let _lease = crate::code::Lease::write(&root)?;
            service.save_note(
                &project_id,
                &id,
                &content,
                revision.as_deref(),
                copy.as_deref(),
            )
        }
        None => service.note(&project_id, &id),
    })
    .await
}
#[tauri::command]
pub async fn library_external(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    path: String,
    open: bool,
) -> Result<(), String> {
    trusted(&view)?;
    let file = app
        .state::<LibraryState>()
        .service
        .external_path(&project_id, &path)?;
    if open {
        let extension = file
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ![
            "pdf", "md", "txt", "csv", "png", "jpg", "jpeg", "svg", "bib", "tex", "json",
        ]
        .contains(&extension.as_str())
        {
            return Err("该文件类型不允许直接执行，请在文件管理器中打开。".into());
        }
        app.opener()
            .open_path(file.to_string_lossy(), None::<String>)
            .map_err(|e| e.to_string())
    } else {
        app.opener()
            .reveal_item_in_dir(file)
            .map_err(|e| e.to_string())
    }
}
#[tauri::command]
pub async fn library_import_bytes(
    app: tauri::AppHandle,
    view: tauri::Webview,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<Scan, String> {
    trusted(&view)?;
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Destination {
        project_id: String,
        folder: String,
        name: String,
    }
    // ASCII JSON escapes keep Chinese filenames valid in HTTP headers.
    let destination: Destination = serde_json::from_str(
        request
            .headers()
            .get("x-capsio-file")
            .and_then(|value| value.to_str().ok())
            .ok_or("缺少拖入文件信息。")?,
    )
    .map_err(|_| "拖入文件信息无效。")?;
    project(&state, &destination.project_id)?;
    crate::collaboration::permissions::require_write(
        &state.storage,
        &destination.project_id,
        "library",
    )?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("拖入文件内容无效。".into());
    };
    if bytes.len() as u64 > capsio_core::library::PDF_LIMIT {
        return Err("文件名无效或文件超过 150 MiB。".into());
    }
    let bytes = bytes.clone();
    let service = app.state::<LibraryState>().service.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = service
            .root(&destination.project_id)?
            .ok_or("请先打开文献文件夹。")?;
        let _lease = crate::code::Lease::write(&root)?;
        service.import_bytes(
            &destination.project_id,
            &destination.folder,
            &destination.name,
            &bytes,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Mounts a Capsio-managed literature folder (`projects/literature-<id>`) when the project
/// does not have one yet, or scans the existing folder.
pub(crate) fn ensure_managed_sync<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    state: &AppState,
    project_id: &str,
) -> Result<Scan, String> {
    if !capsio_core::workspace::valid_id(project_id) {
        return Err("项目标识无效。".into());
    }
    let service = app.state::<LibraryState>().service.clone();
    if service.root(project_id)?.is_some() {
        return service.operate(project_id, Operation::Scan);
    }
    let folder = state
        .storage
        .directory()
        .join("projects")
        .join(format!("literature-{project_id}"));
    std::fs::create_dir_all(&folder).map_err(|e| format!("无法创建托管文献目录：{e}"))?;
    crate::research::check_literature(&state.storage, &state.files, project_id, &folder)?;
    app.state::<crate::agent::AgentState>()
        .protect(None, None, Some(project_id))?;
    service.mount(project_id, &folder)
}

#[tauri::command]
pub async fn library_ensure_managed<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Scan, String> {
    trusted(&view)?;
    project(&state, &project_id)?;
    crate::collaboration::permissions::require_write(&state.storage, &project_id, "library")?;
    let a = app.clone();
    let id = project_id.clone();
    let scan = crate::ipc::blocking(move || {
        let state = a.state::<AppState>();
        ensure_managed_sync(&a, &state, &id)
    })
    .await?;
    watch(&app, &project_id)?;
    Ok(scan)
}

#[tauri::command]
pub async fn library_import_source<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    state: State<'_, AppState>,
    project_id: String,
    folder: String,
    input: String,
) -> Result<crate::literature::source_import::ImportedSourcePaper, String> {
    trusted(&view)?;
    project(&state, &project_id)?;
    crate::collaboration::permissions::require_write(&state.storage, &project_id, "library")?;
    let clean_folder = crate::literature::connector::normalize_folder(&folder)?;
    let (bytes, meta) =
        crate::literature::source_import::resolve_and_download(&project_id, &clean_folder, &input)
            .await?;
    crate::literature::connector::validate_pdf_bytes(&bytes)?;
    let safe_name = crate::literature::connector::sanitize_pdf_filename(
        meta.filename.as_deref(),
        meta.title.as_deref(),
        meta.year.as_deref(),
    );
    let a = app.clone();
    let id = project_id.clone();
    let outcome = crate::ipc::blocking(move || {
        let state = a.state::<AppState>();
        let service = a.state::<LibraryState>().service.clone();
        let root = match service.root(&id)? {
            Some(existing) => existing,
            None => {
                let scan = ensure_managed_sync(&a, &state, &id)?;
                PathBuf::from(scan.root.ok_or("请先打开文献文件夹。")?)
            }
        };
        let temp_dir = state.storage.directory().join("connector-tmp");
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("无法准备临时目录：{e}"))?;
        let temp_path = temp_dir.join(format!("{}.pdf", uuid::Uuid::new_v4()));
        std::fs::write(&temp_path, &bytes).map_err(|e| format!("写入临时 PDF 失败：{e}"))?;
        let added = (|| {
            let _lease = crate::code::Lease::write(&root)?;
            service.add_pdf(&id, &clean_folder, &temp_path, &safe_name, None)
        })();
        let _ = std::fs::remove_file(&temp_path);
        let (binding, is_new) = added?;
        if let Some(reference) = crate::literature::connector::build_reference(&meta) {
            let _ = service.merge_record(&id, &binding.fingerprint, &reference, &[]);
        }
        let filename = PathBuf::from(&binding.path)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or(&safe_name)
            .to_string();
        let title = meta
            .title
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| filename.trim_end_matches(".pdf").to_string());
        Ok(crate::literature::source_import::ImportedSourcePaper {
            paper_id: binding.id,
            path: binding.path,
            filename,
            title,
            duplicate: !is_new,
        })
    })
    .await?;
    let _ = watch(&app, &project_id);
    let _ = app.emit(
        "library-changed",
        serde_json::json!({ "projectId": project_id, "error": serde_json::Value::Null }),
    );
    crate::translation::translator::wake(&app);
    Ok(outcome)
}
