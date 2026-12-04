//! Lightweight Tauri 2 Android shell backed by `capsio-sync`.
//! Exposes strongly typed IPC commands with zero desktop-only runtime dependencies.

use capsio_sync::types::{
    AuthSession, CacheStats, ChatMessage, ChatReply, CloudProject, MobileDocSummary,
    MobileDocument, MobileNote, MobilePaper, OfficialModelCatalog, SyncSummary, UploadOutcome,
    UserProfile,
};
use capsio_sync::MobileSyncEngine;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use tauri::{Manager, State};

struct MobileState {
    engine: Arc<MobileSyncEngine>,
}

#[tauri::command]
fn mobile_session(state: State<'_, MobileState>) -> Result<AuthSession, String> {
    state.engine.session()
}

#[tauri::command]
fn mobile_set_endpoint(
    state: State<'_, MobileState>,
    endpoint: String,
) -> Result<AuthSession, String> {
    state.engine.set_endpoint(&endpoint)
}

#[tauri::command]
async fn mobile_send_code(state: State<'_, MobileState>, phone: String) -> Result<(), String> {
    state.engine.send_code(&phone).await
}

#[tauri::command]
async fn mobile_sign_in_code(
    state: State<'_, MobileState>,
    phone: String,
    code: String,
) -> Result<AuthSession, String> {
    state.engine.sign_in_code(&phone, &code).await
}

#[tauri::command]
async fn mobile_sign_in_password(
    state: State<'_, MobileState>,
    phone: String,
    password: String,
) -> Result<AuthSession, String> {
    state.engine.sign_in_password(&phone, &password).await
}

#[tauri::command]
async fn mobile_register(
    state: State<'_, MobileState>,
    phone: String,
    code: String,
    password: String,
) -> Result<AuthSession, String> {
    state.engine.register(&phone, &code, &password).await
}

#[tauri::command]
async fn mobile_reset_password(
    state: State<'_, MobileState>,
    phone: String,
    code: String,
    password: String,
) -> Result<AuthSession, String> {
    state.engine.reset_password(&phone, &code, &password).await
}

#[tauri::command]
async fn mobile_sign_out(state: State<'_, MobileState>) -> Result<AuthSession, String> {
    state.engine.sign_out().await
}

#[tauri::command]
async fn mobile_profile(state: State<'_, MobileState>) -> Result<UserProfile, String> {
    state.engine.fetch_profile().await
}

#[tauri::command]
async fn mobile_billing(state: State<'_, MobileState>) -> Result<Value, String> {
    state.engine.fetch_billing().await
}

#[tauri::command]
async fn mobile_sync_all(state: State<'_, MobileState>) -> Result<SyncSummary, String> {
    state.engine.sync_all().await
}

#[tauri::command]
async fn mobile_sync_project(
    state: State<'_, MobileState>,
    project_id: String,
) -> Result<SyncSummary, String> {
    state.engine.sync_project(&project_id).await
}

#[tauri::command]
fn mobile_projects(state: State<'_, MobileState>) -> Result<Vec<CloudProject>, String> {
    state.engine.list_projects()
}

#[tauri::command]
fn mobile_papers(
    state: State<'_, MobileState>,
    project_id: String,
) -> Result<Vec<MobilePaper>, String> {
    state.engine.list_papers(&project_id)
}

#[tauri::command]
fn mobile_docs(
    state: State<'_, MobileState>,
    project_id: String,
) -> Result<Vec<MobileDocSummary>, String> {
    state.engine.list_docs(&project_id)
}

#[tauri::command]
async fn mobile_pdf(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
    translation: bool,
    pin: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let bytes = state
        .engine
        .get_pdf_bytes(&project_id, &path, translation, pin.unwrap_or(false))
        .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn mobile_set_paper_pinned(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
    pinned: bool,
) -> Result<(), String> {
    state
        .engine
        .set_paper_pinned(&project_id, &path, pinned)
        .await
}

#[tauri::command]
fn mobile_save_progress(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
    page: u32,
    ratio: f64,
    mode: String,
) -> Result<(), String> {
    state
        .engine
        .save_reading_progress(&project_id, &path, page, ratio, &mode)
}

#[tauri::command]
async fn mobile_read_note(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
) -> Result<MobileNote, String> {
    state.engine.read_paper_note(&project_id, &path).await
}

#[tauri::command]
async fn mobile_save_note(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
    content: String,
) -> Result<MobileNote, String> {
    state
        .engine
        .save_paper_note(&project_id, &path, &content)
        .await
}

#[tauri::command]
async fn mobile_read_record(
    state: State<'_, MobileState>,
    project_id: String,
    fingerprint: String,
) -> Result<Value, String> {
    state
        .engine
        .read_paper_record(&project_id, &fingerprint)
        .await
}

#[tauri::command]
async fn mobile_save_record(
    state: State<'_, MobileState>,
    project_id: String,
    fingerprint: String,
    record: Value,
) -> Result<Value, String> {
    state
        .engine
        .save_paper_record(&project_id, &fingerprint, record)
        .await
}

#[tauri::command]
async fn mobile_read_doc(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
) -> Result<MobileDocument, String> {
    state.engine.read_doc(&project_id, &path).await
}

#[tauri::command]
async fn mobile_save_doc(
    state: State<'_, MobileState>,
    project_id: String,
    path: String,
    content: Value,
) -> Result<MobileDocument, String> {
    state.engine.save_doc(&project_id, &path, content).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadMeta {
    project_id: String,
    #[serde(default)]
    folder: String,
    filename: String,
}

#[tauri::command]
async fn mobile_upload_pdf(
    state: State<'_, MobileState>,
    request: tauri::ipc::Request<'_>,
) -> Result<UploadOutcome, String> {
    let raw_meta = request
        .headers()
        .get("x-capsio-upload")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "缺少上传文件信息。".to_string())?;
    let meta: UploadMeta =
        serde_json::from_str(raw_meta).map_err(|_| "上传文件信息格式无效。".to_string())?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("上传文件内容无效。".into());
    };
    state
        .engine
        .upload_pdf(&meta.project_id, &meta.folder, &meta.filename, bytes)
        .await
}

#[tauri::command]
fn mobile_cache_stats(state: State<'_, MobileState>) -> Result<CacheStats, String> {
    state.engine.cache_stats()
}

#[tauri::command]
fn mobile_clear_cache(
    state: State<'_, MobileState>,
    keep_pinned: bool,
) -> Result<CacheStats, String> {
    state.engine.clear_cache(keep_pinned)
}

#[tauri::command]
async fn mobile_list_models(state: State<'_, MobileState>) -> Result<OfficialModelCatalog, String> {
    state.engine.list_models().await
}

#[tauri::command]
async fn mobile_ask_ai(
    state: State<'_, MobileState>,
    model: String,
    messages: Vec<ChatMessage>,
    max_tokens: Option<u32>,
) -> Result<ChatReply, String> {
    state.engine.ask_ai(&model, &messages, max_tokens).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| std::io::Error::other(e.to_string()))?;
            let engine = MobileSyncEngine::open(data_dir).map_err(std::io::Error::other)?;
            app.manage(MobileState {
                engine: Arc::new(engine),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mobile_session,
            mobile_set_endpoint,
            mobile_send_code,
            mobile_sign_in_code,
            mobile_sign_in_password,
            mobile_register,
            mobile_reset_password,
            mobile_sign_out,
            mobile_profile,
            mobile_billing,
            mobile_sync_all,
            mobile_sync_project,
            mobile_projects,
            mobile_papers,
            mobile_docs,
            mobile_pdf,
            mobile_set_paper_pinned,
            mobile_save_progress,
            mobile_read_note,
            mobile_save_note,
            mobile_read_record,
            mobile_save_record,
            mobile_read_doc,
            mobile_save_doc,
            mobile_upload_pdf,
            mobile_cache_stats,
            mobile_clear_cache,
            mobile_list_models,
            mobile_ask_ai,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Capsio mobile");
}
