//! Serializable DTOs shared between `capsio-sync`, Android Tauri commands, and frontend clients.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_ENDPOINT: &str = match option_env!("CAPSIO_COLLAB_ENDPOINT") {
    Some(endpoint) => endpoint,
    None => "https://capsio.cloud",
};

/// Domains pulled by mobile devices (skips heavy `code`, `writing`, and `ai` file domains).
pub const MOBILE_DOMAINS: &[&str] = &["project", "record", "doc", "library", "experiment", "run"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthSession {
    pub client_id: String,
    pub endpoint: String,
    pub authenticated: bool,
    pub user_id: Option<String>,
    pub phone: Option<String>,
    pub name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub user_id: String,
    pub phone: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub id: String,
    pub phone: String,
    pub name: String,
    pub has_password: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudProject {
    pub id: String,
    pub name: String,
    pub role: String,
    pub owner_id: Option<String>,
    pub color: Option<String>,
    pub description: Option<String>,
    pub change_seq: u64,
    pub cursor: u64,
    pub updated_at: Option<String>,
    pub synced_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEntity {
    pub domain: String,
    pub path: String,
    pub revision: u64,
    pub change_seq: u64,
    pub deleted: bool,
    pub hash: Option<String>,
    pub size: Option<u64>,
    pub blob_id: Option<String>,
    pub content: Option<Value>,
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgress {
    pub page: u32,
    pub ratio: f64,
    /// `"original"` or `"translation"`
    pub mode: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePaper {
    pub project_id: String,
    pub path: String,
    pub folder: String,
    pub filename: String,
    pub fingerprint: String,
    pub size_bytes: u64,
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<String>,
    pub venue: Option<String>,
    pub doi: Option<String>,
    pub has_translation: bool,
    pub translation_size_bytes: Option<u64>,
    pub has_note: bool,
    pub cached_original: bool,
    pub cached_translation: bool,
    pub pinned: bool,
    pub highlight_count: usize,
    pub updated_at: Option<String>,
    pub progress: Option<ReadingProgress>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDocSummary {
    pub project_id: String,
    pub path: String,
    pub id: String,
    pub title: String,
    pub revision: u64,
    pub size_bytes: u64,
    pub updated_at: Option<String>,
}

fn default_sync_state() -> String {
    "synced".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileNote {
    pub project_id: String,
    pub pdf_path: String,
    pub note_path: String,
    pub content: String,
    pub revision: u64,
    #[serde(default = "default_sync_state")]
    pub sync_state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDocument {
    pub project_id: String,
    pub path: String,
    pub title: String,
    pub revision: u64,
    pub content: Value,
    #[serde(default = "default_sync_state")]
    pub sync_state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSummary {
    pub projects: usize,
    pub entities_pulled: usize,
    pub metadata_cached: usize,
    #[serde(default)]
    pub outbox_pushed: usize,
    #[serde(default)]
    pub outbox_conflicts: usize,
    pub synced_at: String,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItem {
    pub id: i64,
    pub project_id: String,
    pub domain: String,
    pub path: String,
    pub content_type: String,
    pub base_revision: u64,
    /// `"pending"` or `"conflict"`
    pub status: String,
    pub last_error: Option<String>,
    pub attempts: u32,
    pub updated_at: i64,
    pub local_preview: String,
    pub remote_preview: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxFlushSummary {
    pub pushed: usize,
    pub merged: usize,
    pub conflicts: usize,
    pub remaining: usize,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub total_bytes: u64,
    pub pinned_bytes: u64,
    pub item_count: usize,
    pub limit_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialModel {
    pub id: String,
    pub name: String,
    pub available: bool,
    #[serde(default)]
    pub tier: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialModelCatalog {
    pub models: Vec<OfficialModel>,
    pub default_model: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReply {
    pub model: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadOutcome {
    pub project_id: String,
    pub path: String,
    pub fingerprint: String,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default = "default_sync_state")]
    pub sync_state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MetricPoint {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileExperiment {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub purpose: String,
    pub updated_at: Option<String>,
    pub run_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileRun {
    pub id: String,
    pub project_id: String,
    pub experiment_id: Option<String>,
    pub name: String,
    pub status: String,
    pub model: Option<String>,
    pub dataset: Option<String>,
    pub branch: Option<String>,
    pub git_commit: Option<String>,
    pub exit_code: Option<i32>,
    pub metrics: Vec<MetricPoint>,
    pub notes: Option<String>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileExperimentBoard {
    pub project_id: String,
    pub experiments: Vec<MobileExperiment>,
    pub runs: Vec<MobileRun>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RadarPaper {
    pub id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub abstract_text: String,
    pub published: Option<String>,
    pub venue: Option<String>,
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub url: String,
    pub pdf_url: Option<String>,
    pub citations: Option<u64>,
    pub topic: Option<String>,
    #[serde(default)]
    pub saved: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RadarFeed {
    pub project_id: String,
    pub query: String,
    pub refreshed_at: String,
    pub items: Vec<RadarPaper>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BatchCacheOutcome {
    pub total: usize,
    pub downloaded: usize,
    pub already_cached: usize,
    pub failed: usize,
    pub total_bytes: u64,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub minimum_version: Option<String>,
    pub update_available: bool,
    pub update_required: bool,
    pub download_url: Option<String>,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub sha256: Option<String>,
    pub checked_at: String,
}
