//! Lightweight Tauri 2 Android shell backed by `capsio-sync`.
//! Exposes strongly typed IPC commands with zero desktop-only runtime dependencies.

use capsio_sync::types::{
    AppUpdateInfo, AuthSession, BatchCacheOutcome, CacheStats, ChatMessage, ChatReply,
    CloudProject, MobileDocSummary, MobileDocument, MobileExperimentBoard, MobileNote, MobilePaper,
    OfficialModelCatalog, OutboxFlushSummary, OutboxItem, RadarFeed, SyncSummary, UploadOutcome,
    UserProfile,
};
use capsio_sync::MobileSyncEngine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;

struct MobileState {
    engine: Arc<MobileSyncEngine>,
    data_dir: PathBuf,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingShare {
    kind: String,
    #[serde(default)]
    file_id: Option<String>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size_bytes: Option<u64>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    extracted_url: Option<String>,
    #[serde(default)]
    created_at: Option<i64>,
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

#[tauri::command]
async fn mobile_outbox(state: State<'_, MobileState>) -> Result<Vec<OutboxItem>, String> {
    state.engine.list_outbox().await
}

#[tauri::command]
async fn mobile_flush_outbox(state: State<'_, MobileState>) -> Result<OutboxFlushSummary, String> {
    state.engine.flush_outbox().await
}

#[tauri::command]
async fn mobile_resolve_conflict(
    state: State<'_, MobileState>,
    outbox_id: i64,
    strategy: String,
) -> Result<OutboxFlushSummary, String> {
    state.engine.resolve_conflict(outbox_id, &strategy).await
}

#[tauri::command]
async fn mobile_import_paper_url(
    state: State<'_, MobileState>,
    project_id: String,
    folder: String,
    raw_input: String,
    title_hint: Option<String>,
) -> Result<UploadOutcome, String> {
    state
        .engine
        .import_paper_from_url(&project_id, &folder, &raw_input, title_hint.as_deref())
        .await
}

fn valid_share_file_id(file_id: &str) -> bool {
    !file_id.is_empty()
        && file_id.len() <= 64
        && file_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn pending_shares_dir(state: &MobileState) -> PathBuf {
    state.data_dir.join("pending-shares")
}

fn clear_pending_shares(state: &MobileState) {
    let dir = pending_shares_dir(state);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
}

#[tauri::command]
fn mobile_take_pending_share(state: State<'_, MobileState>) -> Result<Option<PendingShare>, String> {
    let manifest = pending_shares_dir(&state).join("latest.json");
    if !manifest.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&manifest).map_err(|e| format!("读取分享信息失败：{e}"))?;
    let mut item: PendingShare =
        serde_json::from_str(&raw).map_err(|_| "分享数据格式无效。".to_string())?;
    if item.kind == "text" {
        if let Some(text) = item.text.as_deref() {
            item.extracted_url = capsio_sync::import::extract_first_url(text);
        }
    }
    Ok(Some(item))
}

#[tauri::command]
fn mobile_dismiss_pending_share(state: State<'_, MobileState>) -> Result<(), String> {
    clear_pending_shares(&state);
    Ok(())
}

#[tauri::command]
async fn mobile_import_shared_pdf(
    state: State<'_, MobileState>,
    project_id: String,
    folder: String,
    file_id: String,
    filename: String,
) -> Result<UploadOutcome, String> {
    if !valid_share_file_id(&file_id) {
        return Err("分享文件标识无效。".into());
    }
    let pdf_path = pending_shares_dir(&state).join(format!("{file_id}.pdf"));
    let bytes = fs::read(&pdf_path).map_err(|e| format!("读取分享 PDF 失败：{e}"))?;
    let outcome = state
        .engine
        .upload_pdf(&project_id, &folder, &filename, &bytes)
        .await?;
    clear_pending_shares(&state);
    Ok(outcome)
}

#[tauri::command]
fn mobile_experiments(
    state: State<'_, MobileState>,
    project_id: String,
) -> Result<MobileExperimentBoard, String> {
    state.engine.list_experiments(&project_id)
}

#[tauri::command]
async fn mobile_radar_feed(
    state: State<'_, MobileState>,
    project_id: String,
    query: Option<String>,
    force_refresh: bool,
) -> Result<RadarFeed, String> {
    state
        .engine
        .get_radar_feed(&project_id, query.as_deref(), force_refresh)
        .await
}

#[tauri::command]
fn mobile_dismiss_radar_paper(
    state: State<'_, MobileState>,
    project_id: String,
    work_id: String,
) -> Result<(), String> {
    state.engine.dismiss_radar_paper(&project_id, &work_id)
}

#[tauri::command]
async fn mobile_save_radar_paper(
    state: State<'_, MobileState>,
    project_id: String,
    folder: String,
    work_id: String,
    paper_url: String,
    title_hint: Option<String>,
) -> Result<UploadOutcome, String> {
    state
        .engine
        .save_radar_paper(
            &project_id,
            &folder,
            &work_id,
            &paper_url,
            title_hint.as_deref(),
        )
        .await
}

#[tauri::command]
async fn mobile_pin_folder(
    state: State<'_, MobileState>,
    project_id: String,
    folder: String,
    include_translations: bool,
) -> Result<BatchCacheOutcome, String> {
    state
        .engine
        .pin_folder(&project_id, &folder, include_translations)
        .await
}

#[tauri::command]
fn mobile_unpin_folder(
    state: State<'_, MobileState>,
    project_id: String,
    folder: String,
) -> Result<usize, String> {
    state.engine.unpin_folder(&project_id, &folder)
}

#[tauri::command]
async fn mobile_precache_recent(
    state: State<'_, MobileState>,
    project_id: String,
    max_papers: Option<usize>,
    max_mb: Option<u64>,
) -> Result<BatchCacheOutcome, String> {
    let bytes = max_mb.unwrap_or(120).saturating_mul(1024 * 1024);
    state
        .engine
        .precache_recent(&project_id, max_papers.unwrap_or(10), bytes)
        .await
}

#[tauri::command]
async fn mobile_check_update(
    state: State<'_, MobileState>,
    manifest_url: Option<String>,
) -> Result<AppUpdateInfo, String> {
    state
        .engine
        .check_update(env!("CARGO_PKG_VERSION"), manifest_url.as_deref())
        .await
}

#[tauri::command]
fn mobile_open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅允许打开 http 或 https 外部链接。".into());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("无法打开外部链接：{e}"))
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
            let engine = MobileSyncEngine::open(&data_dir).map_err(std::io::Error::other)?;
            app.manage(MobileState {
                engine: Arc::new(engine),
                data_dir,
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
            mobile_outbox,
            mobile_flush_outbox,
            mobile_resolve_conflict,
            mobile_import_paper_url,
            mobile_take_pending_share,
            mobile_dismiss_pending_share,
            mobile_import_shared_pdf,
            mobile_experiments,
            mobile_radar_feed,
            mobile_dismiss_radar_paper,
            mobile_save_radar_paper,
            mobile_pin_folder,
            mobile_unpin_folder,
            mobile_precache_recent,
            mobile_check_update,
            mobile_open_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Capsio mobile");
}
