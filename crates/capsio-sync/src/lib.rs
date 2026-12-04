//! Shared Capsio mobile/cloud sync engine: authentication, domain-scoped incremental sync,
//! on-demand PDF/translation streaming with LRU cache, note/highlight/document editing, and
//! official AI gateway access.

pub mod client;
pub mod store;
pub mod types;

use crate::client::{sha256_hex, CloudClient};
use crate::store::SyncStore;
use crate::types::{
    AuthSession, CacheStats, ChatMessage, ChatReply, CloudProject, MobileDocSummary,
    MobileDocument, MobileNote, MobilePaper, OfficialModelCatalog, SyncEntity, SyncSummary,
    UploadOutcome, UserProfile, MOBILE_DOMAINS,
};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

const TINY_METADATA_LIMIT: u64 = 512 * 1024;
const PULL_PAGE_LIMIT: u64 = 500;
const PDF_LIMIT_BYTES: usize = 150 * 1024 * 1024;

pub struct MobileSyncEngine {
    store: Arc<SyncStore>,
    client: CloudClient,
}

impl MobileSyncEngine {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, String> {
        let store = Arc::new(SyncStore::open(data_dir)?);
        let client = CloudClient::new(Arc::clone(&store))?;
        Ok(Self { store, client })
    }

    pub fn session(&self) -> Result<AuthSession, String> {
        let client_id = self.store.client_id()?;
        let endpoint = self.store.endpoint()?;
        let auth = self.store.get_auth()?;
        Ok(match auth {
            Some(tokens) => AuthSession {
                client_id,
                endpoint,
                authenticated: true,
                user_id: Some(tokens.user_id),
                phone: Some(tokens.phone),
                name: tokens.name,
            },
            None => AuthSession {
                client_id,
                endpoint,
                authenticated: false,
                user_id: None,
                phone: None,
                name: None,
            },
        })
    }

    pub fn set_endpoint(&self, endpoint: &str) -> Result<AuthSession, String> {
        let normalized = CloudClient::normalize_endpoint(endpoint)?;
        self.store.set_endpoint(&normalized)?;
        self.session()
    }

    pub async fn send_code(&self, phone: &str) -> Result<(), String> {
        self.client.send_code(phone).await
    }

    pub async fn sign_in_code(&self, phone: &str, code: &str) -> Result<AuthSession, String> {
        self.client.sign_in_code(phone, code).await?;
        let _ = self.client.fetch_profile().await;
        self.session()
    }

    pub async fn sign_in_password(
        &self,
        phone: &str,
        password: &str,
    ) -> Result<AuthSession, String> {
        self.client.sign_in_password(phone, password).await?;
        let _ = self.client.fetch_profile().await;
        self.session()
    }

    pub async fn register(
        &self,
        phone: &str,
        code: &str,
        password: &str,
    ) -> Result<AuthSession, String> {
        self.client.register(phone, code, password).await?;
        let _ = self.client.fetch_profile().await;
        self.session()
    }

    pub async fn reset_password(
        &self,
        phone: &str,
        code: &str,
        password: &str,
    ) -> Result<AuthSession, String> {
        self.client.reset_password(phone, code, password).await?;
        let _ = self.client.fetch_profile().await;
        self.session()
    }

    pub async fn sign_out(&self) -> Result<AuthSession, String> {
        self.client.sign_out().await?;
        self.session()
    }

    pub async fn fetch_profile(&self) -> Result<UserProfile, String> {
        self.client.fetch_profile().await
    }

    pub async fn fetch_billing(&self) -> Result<Value, String> {
        self.client.fetch_billing().await
    }

    pub fn list_projects(&self) -> Result<Vec<CloudProject>, String> {
        self.store.list_projects()
    }

    /// Syncs project catalog and domain-scoped entities (`MOBILE_DOMAINS`) across all projects.
    pub async fn sync_all(&self) -> Result<SyncSummary, String> {
        let projects = self.client.list_projects().await?;
        self.store.upsert_projects(&projects)?;
        let mut entities_pulled = 0usize;
        let mut metadata_cached = 0usize;
        let mut errors = Vec::new();
        for project in &projects {
            match self.sync_project_inner(&project.id).await {
                Ok((pulled, cached)) => {
                    entities_pulled += pulled;
                    metadata_cached += cached;
                }
                Err(error) => errors.push(format!("{}：{error}", project.name)),
            }
        }
        Ok(SyncSummary {
            projects: projects.len(),
            entities_pulled,
            metadata_cached,
            synced_at: Utc::now().to_rfc3339(),
            errors,
        })
    }

    pub async fn sync_project(&self, project_id: &str) -> Result<SyncSummary, String> {
        let (entities_pulled, metadata_cached) = self.sync_project_inner(project_id).await?;
        Ok(SyncSummary {
            projects: 1,
            entities_pulled,
            metadata_cached,
            synced_at: Utc::now().to_rfc3339(),
            errors: Vec::new(),
        })
    }

    async fn sync_project_inner(&self, project_id: &str) -> Result<(usize, usize), String> {
        let mut cursor = self.store.project_cursor(project_id)?;
        let mut total_pulled = 0usize;
        let mut tiny_blobs: Vec<(String, String)> = Vec::new();
        let synced_at = Utc::now().to_rfc3339();

        for _ in 0..200 {
            let page = self
                .client
                .pull_entities(project_id, cursor, PULL_PAGE_LIMIT, MOBILE_DOMAINS)
                .await?;
            total_pulled += page.entities.len();
            for entity in &page.entities {
                if !entity.deleted && is_tiny_metadata_entity(entity) {
                    if let (Some(blob_id), Some(sha)) =
                        (entity.blob_id.as_deref(), entity.hash.as_deref())
                    {
                        if !self
                            .store
                            .is_blob_cached(sha)
                            .map(|(c, _)| c)
                            .unwrap_or(false)
                        {
                            tiny_blobs.push((blob_id.to_string(), sha.to_string()));
                        }
                    }
                }
            }
            let next_cursor = page.next_since.max(cursor);
            self.store
                .apply_entities(project_id, &page.entities, next_cursor, &synced_at)?;
            if !page.has_more || next_cursor == cursor {
                break;
            }
            cursor = next_cursor;
        }

        // Pre-fetch small metadata JSONs (paper records & doc titles) so lists render rich info immediately.
        let mut metadata_cached = 0usize;
        for (blob_id, sha) in tiny_blobs.into_iter().take(60) {
            if let Ok(bytes) = self.client.download_blob(&blob_id, Some(&sha)).await {
                if self.store.put_cached_blob(&sha, &bytes, false).is_ok() {
                    metadata_cached += 1;
                }
            }
        }
        Ok((total_pulled, metadata_cached))
    }

    pub fn list_papers(&self, project_id: &str) -> Result<Vec<MobilePaper>, String> {
        self.store.list_papers(project_id)
    }

    pub fn list_docs(&self, project_id: &str) -> Result<Vec<MobileDocSummary>, String> {
        self.store.list_docs(project_id)
    }

    /// Streams or loads from local LRU cache the PDF bytes for either the original paper or its
    /// PC-generated full-text translation.
    pub async fn get_pdf_bytes(
        &self,
        project_id: &str,
        pdf_path: &str,
        translation: bool,
        pin: bool,
    ) -> Result<Vec<u8>, String> {
        let pdf_entity = self
            .store
            .get_entity(project_id, "library", pdf_path)?
            .filter(|e| !e.deleted)
            .ok_or_else(|| "未找到该论文，请先刷新同步。".to_string())?;
        let target = if translation {
            let fp = pdf_entity
                .hash
                .as_deref()
                .ok_or_else(|| "论文指纹缺失。".to_string())?;
            let trans_path = format!(".scientify/translations/{fp}.pdf");
            self.store
                .get_entity(project_id, "library", &trans_path)?
                .filter(|e| !e.deleted)
                .ok_or_else(|| "该论文暂未在 PC 端完成全文翻译。".to_string())?
        } else {
            pdf_entity
        };

        let sha = target
            .hash
            .as_deref()
            .ok_or_else(|| "论文缺少内容摘要。".to_string())?;
        if let Some(bytes) = self.store.read_cached_blob(sha)? {
            if pin {
                let _ = self.store.set_blob_pinned(sha, true);
            }
            return Ok(bytes);
        }
        let blob_id = target
            .blob_id
            .as_deref()
            .ok_or_else(|| "论文文件尚未完成云端上传。".to_string())?;
        let bytes = self.client.download_blob(blob_id, Some(sha)).await?;
        self.store.put_cached_blob(sha, &bytes, pin)?;
        Ok(bytes)
    }

    pub async fn set_paper_pinned(
        &self,
        project_id: &str,
        pdf_path: &str,
        pinned: bool,
    ) -> Result<(), String> {
        if pinned {
            let _ = self
                .get_pdf_bytes(project_id, pdf_path, false, true)
                .await?;
            let _ = self.get_pdf_bytes(project_id, pdf_path, true, true).await;
            return Ok(());
        }
        if let Some(pdf_entity) = self.store.get_entity(project_id, "library", pdf_path)? {
            if let Some(fp) = pdf_entity.hash.as_deref() {
                let _ = self.store.set_blob_pinned(fp, false);
                let trans_path = format!(".scientify/translations/{fp}.pdf");
                if let Some(tr) = self.store.get_entity(project_id, "library", &trans_path)? {
                    if let Some(tr_sha) = tr.hash.as_deref() {
                        let _ = self.store.set_blob_pinned(tr_sha, false);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn save_reading_progress(
        &self,
        project_id: &str,
        pdf_path: &str,
        page: u32,
        ratio: f64,
        mode: &str,
    ) -> Result<(), String> {
        let key = format!("{project_id}:{pdf_path}");
        self.store.save_reading_progress(&key, page, ratio, mode)
    }

    pub async fn read_paper_note(
        &self,
        project_id: &str,
        pdf_path: &str,
    ) -> Result<MobileNote, String> {
        let note_path = sidecar_note_path(pdf_path)?;
        let Some(entity) = self
            .store
            .get_entity(project_id, "library", &note_path)?
            .filter(|e| !e.deleted)
        else {
            return Ok(MobileNote {
                project_id: project_id.to_string(),
                pdf_path: pdf_path.to_string(),
                note_path,
                content: String::new(),
                revision: 0,
            });
        };
        let bytes = self.fetch_entity_bytes(&entity).await?;
        let content = String::from_utf8(bytes).map_err(|_| "笔记内容不是有效的 UTF-8 文本。")?;
        Ok(MobileNote {
            project_id: project_id.to_string(),
            pdf_path: pdf_path.to_string(),
            note_path,
            content,
            revision: entity.revision,
        })
    }

    pub async fn save_paper_note(
        &self,
        project_id: &str,
        pdf_path: &str,
        content: &str,
    ) -> Result<MobileNote, String> {
        let note_path = sidecar_note_path(pdf_path)?;
        let bytes = content.as_bytes();
        let entity = self
            .push_file_entity(project_id, "library", &note_path, bytes, "text/markdown")
            .await?;
        Ok(MobileNote {
            project_id: project_id.to_string(),
            pdf_path: pdf_path.to_string(),
            note_path,
            content: content.to_string(),
            revision: entity.revision,
        })
    }

    pub async fn read_paper_record(
        &self,
        project_id: &str,
        fingerprint: &str,
    ) -> Result<Value, String> {
        let rec_path = paper_record_path(fingerprint)?;
        let Some(entity) = self
            .store
            .get_entity(project_id, "library", &rec_path)?
            .filter(|e| !e.deleted)
        else {
            return Ok(json!({ "version": 1, "annotations": [] }));
        };
        let bytes = self.fetch_entity_bytes(&entity).await?;
        serde_json::from_slice(&bytes).map_err(|_| "论文批注记录 JSON 格式无效。".into())
    }

    /// Saves paper highlights/record back to cloud, union-merging annotations by ID on conflict.
    pub async fn save_paper_record(
        &self,
        project_id: &str,
        fingerprint: &str,
        record: Value,
    ) -> Result<Value, String> {
        let rec_path = paper_record_path(fingerprint)?;
        let bytes = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
        match self
            .push_file_entity(project_id, "library", &rec_path, &bytes, "application/json")
            .await
        {
            Ok(_) => Ok(record),
            Err(err) if err.contains("冲突") || err.contains("远程内容已更新") => {
                // Pull latest remote record and merge annotations by id so highlights are never lost.
                let _ = self.sync_project_inner(project_id).await;
                let remote = self.read_paper_record(project_id, fingerprint).await?;
                let merged = merge_paper_records(&remote, &record);
                let merged_bytes = serde_json::to_vec_pretty(&merged).map_err(|e| e.to_string())?;
                self.push_file_entity(
                    project_id,
                    "library",
                    &rec_path,
                    &merged_bytes,
                    "application/json",
                )
                .await?;
                Ok(merged)
            }
            Err(other) => Err(other),
        }
    }

    pub async fn read_doc(&self, project_id: &str, path: &str) -> Result<MobileDocument, String> {
        let entity = self
            .store
            .get_entity(project_id, "doc", path)?
            .filter(|e| !e.deleted)
            .ok_or_else(|| "文档不存在或已被删除。".to_string())?;
        let bytes = self.fetch_entity_bytes(&entity).await?;
        let content: Value =
            serde_json::from_slice(&bytes).map_err(|_| "文档内容格式无效。".to_string())?;
        let title = content["title"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| path.strip_suffix(".json").unwrap_or(path))
            .to_string();
        Ok(MobileDocument {
            project_id: project_id.to_string(),
            path: path.to_string(),
            title,
            revision: entity.revision,
            content,
        })
    }

    pub async fn save_doc(
        &self,
        project_id: &str,
        path: &str,
        content: Value,
    ) -> Result<MobileDocument, String> {
        let bytes = serde_json::to_vec_pretty(&content).map_err(|e| e.to_string())?;
        let entity = self
            .push_file_entity(project_id, "doc", path, &bytes, "application/json")
            .await?;
        let title = content["title"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| path.strip_suffix(".json").unwrap_or(path))
            .to_string();
        Ok(MobileDocument {
            project_id: project_id.to_string(),
            path: path.to_string(),
            title,
            revision: entity.revision,
            content,
        })
    }

    /// Uploads a new PDF from Android (file picker or system Share Intent) into a project's library.
    pub async fn upload_pdf(
        &self,
        project_id: &str,
        folder: &str,
        filename: &str,
        bytes: &[u8],
    ) -> Result<UploadOutcome, String> {
        if bytes.is_empty() || bytes.len() > PDF_LIMIT_BYTES {
            return Err("PDF 文件为空或超过 150 MiB 限制。".into());
        }
        if !bytes[..bytes.len().min(1024)]
            .windows(5)
            .any(|w| w == b"%PDF-")
        {
            return Err("所选文件不是有效的 PDF。".into());
        }
        let clean_name = sanitize_pdf_name(filename);
        let clean_folder = normalize_folder(folder)?;
        let path = if clean_folder.is_empty() {
            clean_name
        } else {
            format!("{clean_folder}/{clean_name}")
        };
        let entity = self
            .push_file_entity(project_id, "library", &path, bytes, "application/pdf")
            .await?;
        Ok(UploadOutcome {
            project_id: project_id.to_string(),
            path,
            fingerprint: entity.hash.unwrap_or_default(),
            revision: entity.revision,
        })
    }

    pub fn cache_stats(&self) -> Result<CacheStats, String> {
        self.store.cache_stats()
    }

    pub fn clear_cache(&self, keep_pinned: bool) -> Result<CacheStats, String> {
        self.store.clear_cache(keep_pinned)
    }

    pub async fn list_models(&self) -> Result<OfficialModelCatalog, String> {
        self.client.list_models().await
    }

    pub async fn ask_ai(
        &self,
        model: &str,
        messages: &[ChatMessage],
        max_tokens: Option<u32>,
    ) -> Result<ChatReply, String> {
        self.client.ask_ai(model, messages, max_tokens).await
    }

    async fn fetch_entity_bytes(&self, entity: &SyncEntity) -> Result<Vec<u8>, String> {
        if let Some(sha) = entity.hash.as_deref() {
            if let Some(cached) = self.store.read_cached_blob(sha)? {
                return Ok(cached);
            }
        }
        let blob_id = entity
            .blob_id
            .as_deref()
            .ok_or_else(|| "云端缺少对应文件内容。".to_string())?;
        let bytes = self
            .client
            .download_blob(blob_id, entity.hash.as_deref())
            .await?;
        if let Some(sha) = entity.hash.as_deref() {
            let _ = self.store.put_cached_blob(sha, &bytes, false);
        }
        Ok(bytes)
    }

    async fn push_file_entity(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
        bytes: &[u8],
        content_type: &str,
    ) -> Result<SyncEntity, String> {
        let base_revision = self
            .store
            .get_entity(project_id, domain, path)?
            .map(|e| e.revision)
            .unwrap_or(0);
        let (blob_id, sha) = self
            .client
            .upload_blob(project_id, bytes, content_type)
            .await?;
        let device_id = self.store.client_id()?;
        let change = json!({
            "domain": domain,
            "path": path,
            "baseRevision": base_revision,
            "deleted": false,
            "hash": sha,
            "size": bytes.len(),
            "blobId": blob_id,
        });
        let result = self
            .client
            .push_entities(project_id, &device_id, vec![change])
            .await?;
        if let Some(rejected) = result["rejected"].as_array().and_then(|arr| arr.first()) {
            let msg = rejected["message"]
                .as_str()
                .unwrap_or("同步冲突：远程内容已更新，请先刷新同步。");
            return Err(msg.to_string());
        }
        let accepted = result["accepted"]
            .as_array()
            .and_then(|arr| arr.first())
            .ok_or_else(|| "服务器未确认变更结果。".to_string())?;
        let revision = accepted["revision"].as_u64().unwrap_or(base_revision + 1);
        let change_seq = accepted["changeSeq"].as_u64().unwrap_or(0);
        let entity = SyncEntity {
            domain: domain.to_string(),
            path: path.to_string(),
            revision,
            change_seq,
            deleted: false,
            hash: Some(sha.clone()),
            size: Some(bytes.len() as u64),
            blob_id: Some(blob_id),
            content: None,
            updated_at: Some(Utc::now().to_rfc3339()),
        };
        let _ = self.store.put_cached_blob(&sha, bytes, false);
        self.store.upsert_single_entity(project_id, &entity)?;
        Ok(entity)
    }
}

fn is_tiny_metadata_entity(entity: &SyncEntity) -> bool {
    let size_ok = entity.size.unwrap_or(0) <= TINY_METADATA_LIMIT;
    if !size_ok {
        return false;
    }
    match entity.domain.as_str() {
        "doc" => entity.path.ends_with(".json"),
        "library" => {
            entity.path.starts_with(".scientify/papers/") && entity.path.ends_with(".json")
        }
        _ => false,
    }
}

fn sidecar_note_path(pdf_path: &str) -> Result<String, String> {
    if pdf_path.len() < 5 || !pdf_path.to_ascii_lowercase().ends_with(".pdf") {
        return Err("无效的论文路径。".into());
    }
    Ok(format!("{}.notes.md", &pdf_path[..pdf_path.len() - 4]))
}

fn paper_record_path(fingerprint: &str) -> Result<String, String> {
    if fingerprint.len() != 64 || !fingerprint.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("论文指纹无效。".into());
    }
    Ok(format!(".scientify/papers/{fingerprint}.json"))
}

fn sanitize_pdf_name(raw: &str) -> String {
    let tail = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let stem = tail
        .strip_suffix(".pdf")
        .or_else(|| tail.strip_suffix(".PDF"))
        .unwrap_or(tail);
    let clean = capsio_core::paths::replace_refused(stem, ' ');
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean: String = clean.chars().take(120).collect();
    let trimmed = clean.trim_matches([' ', '.']);
    let base = if trimmed.is_empty() {
        "paper".to_string()
    } else if capsio_core::paths::windows_device(trimmed) {
        format!("paper-{trimmed}")
    } else {
        trimmed.to_string()
    };
    format!("{base}.pdf")
}

fn normalize_folder(raw: &str) -> Result<String, String> {
    let replaced = raw.trim().replace('\\', "/");
    let parts: Vec<&str> = replaced
        .split('/')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    for part in &parts {
        if matches!(*part, "." | "..")
            || part.eq_ignore_ascii_case(".scientify")
            || part.eq_ignore_ascii_case(".git")
            || !capsio_core::paths::portable_segment(part)
        {
            return Err("目标子文件夹名称无效。".into());
        }
    }
    Ok(parts.join("/"))
}

/// Union-merges paper highlights by `id` while preferring non-empty reference metadata.
pub fn merge_paper_records(remote: &Value, local: &Value) -> Value {
    let mut out = if remote.is_object() {
        remote.clone()
    } else {
        json!({ "version": 1 })
    };
    if out["reference"]["title"].as_str().unwrap_or("").is_empty() && local["reference"].is_object()
    {
        out["reference"] = local["reference"].clone();
    }
    let mut merged = out["annotations"].as_array().cloned().unwrap_or_default();
    let mut seen: HashSet<String> = merged
        .iter()
        .filter_map(|item| item["id"].as_str().map(str::to_string))
        .collect();
    if let Some(local_list) = local["annotations"].as_array() {
        for item in local_list {
            let id = item["id"].as_str().unwrap_or_default();
            if id.is_empty() || seen.insert(id.to_string()) {
                merged.push(item.clone());
            }
        }
    }
    out["annotations"] = Value::Array(merged);
    // Keep sha helper imported and exercised cleanly.
    let _ = sha256_hex(b"");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_paper_annotations_without_duplicates() {
        let remote = json!({
            "version": 1,
            "reference": { "title": "Remote Title" },
            "annotations": [{ "id": "a1", "text": "one" }]
        });
        let local = json!({
            "version": 1,
            "reference": { "title": "Local Title" },
            "annotations": [
                { "id": "a1", "text": "one" },
                { "id": "a2", "text": "two" }
            ]
        });
        let merged = merge_paper_records(&remote, &local);
        assert_eq!(merged["reference"]["title"], "Remote Title");
        assert_eq!(merged["annotations"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn sanitizes_mobile_uploaded_pdf_names() {
        assert_eq!(sanitize_pdf_name("foo/bar: baz?.pdf"), "bar baz.pdf");
        assert_eq!(sanitize_pdf_name("CON.pdf"), "paper-CON.pdf");
        assert_eq!(sanitize_pdf_name("  "), "paper.pdf");
    }
}
