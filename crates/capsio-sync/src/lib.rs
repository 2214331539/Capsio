//! Shared Capsio mobile/cloud sync engine: authentication, domain-scoped incremental sync,
//! on-demand PDF/translation streaming with LRU cache, note/highlight/document editing, and
//! official AI gateway access.

pub mod client;
pub mod import;
pub mod radar;
pub mod store;
pub mod types;
pub mod updater;

use crate::client::{sha256_hex, CloudClient};
use crate::store::{OutboxRow, SyncStore};
use crate::types::{
    AppUpdateInfo, AuthSession, BatchCacheOutcome, CacheStats, ChatMessage, ChatReply,
    CloudProject, MobileDocSummary, MobileDocument, MobileExperimentBoard, MobileNote, MobilePaper,
    OfficialModelCatalog, OutboxFlushSummary, OutboxItem, RadarFeed, SyncEntity, SyncSummary,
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

    /// Syncs project catalog, flushes queued offline edits, and pulls domain-scoped entities
    /// (`MOBILE_DOMAINS`) across all projects.
    pub async fn sync_all(&self) -> Result<SyncSummary, String> {
        let flushed = self.flush_outbox().await.unwrap_or(OutboxFlushSummary {
            pushed: 0,
            merged: 0,
            conflicts: 0,
            remaining: 0,
            errors: Vec::new(),
        });
        let projects = self.client.list_projects().await?;
        self.store.upsert_projects(&projects)?;
        let mut entities_pulled = 0usize;
        let mut metadata_cached = 0usize;
        let mut errors = flushed.errors;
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
            outbox_pushed: flushed.pushed + flushed.merged,
            outbox_conflicts: flushed.conflicts,
            synced_at: Utc::now().to_rfc3339(),
            errors,
        })
    }

    pub async fn sync_project(&self, project_id: &str) -> Result<SyncSummary, String> {
        let flushed = self
            .flush_outbox_for(Some(project_id))
            .await
            .unwrap_or(OutboxFlushSummary {
                pushed: 0,
                merged: 0,
                conflicts: 0,
                remaining: 0,
                errors: Vec::new(),
            });
        let (entities_pulled, metadata_cached) = self.sync_project_inner(project_id).await?;
        Ok(SyncSummary {
            projects: 1,
            entities_pulled,
            metadata_cached,
            outbox_pushed: flushed.pushed + flushed.merged,
            outbox_conflicts: flushed.conflicts,
            synced_at: Utc::now().to_rfc3339(),
            errors: flushed.errors,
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

    /// Read-only dashboard of synced experiments and recorded/managed runs for a project.
    pub fn list_experiments(&self, project_id: &str) -> Result<MobileExperimentBoard, String> {
        self.store.list_experiments_and_runs(project_id)
    }

    /// Loads or refreshes the project's daily recommended papers stream (cached locally in SQLite).
    pub async fn get_radar_feed(
        &self,
        project_id: &str,
        query_override: Option<&str>,
        force_refresh: bool,
    ) -> Result<RadarFeed, String> {
        let custom = query_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let actions = self.store.list_radar_actions(project_id)?;

        if !force_refresh && custom.is_none() {
            if let Some(mut cached) = self.store.get_radar_cache(project_id)? {
                let fresh_today = cached
                    .refreshed_at
                    .get(..10)
                    .is_some_and(|day| day == Utc::now().format("%Y-%m-%d").to_string());
                if fresh_today && !cached.items.is_empty() {
                    apply_radar_actions(&mut cached, &actions);
                    return Ok(cached);
                }
            }
        }

        let papers = self.store.list_papers(project_id)?;
        let query = if let Some(q) = custom {
            q
        } else {
            let (name, question, field) = self.store.project_research_meta(project_id)?;
            let titles: Vec<String> = papers.iter().map(|p| p.title.clone()).collect();
            radar::derive_project_query(&name, question.as_deref(), field.as_deref(), &titles)
        };

        let raw = match self.client.fetch_openalex_works(&query, 20).await {
            Ok(data) => data,
            Err(err) => {
                // Offline fallback: serve stale cache if available rather than failing blank.
                if let Some(mut cached) = self.store.get_radar_cache(project_id)? {
                    apply_radar_actions(&mut cached, &actions);
                    return Ok(cached);
                }
                return Err(err);
            }
        };

        let existing_dois: HashSet<String> = papers
            .iter()
            .filter_map(|p| p.doi.as_ref().map(|d| d.to_ascii_lowercase()))
            .collect();
        let existing_titles: HashSet<String> = papers
            .iter()
            .map(|p| p.title.trim().to_ascii_lowercase())
            .collect();

        let mut items: Vec<_> = radar::parse_openalex_works(&raw)
            .into_iter()
            .filter(|item| {
                let dup_doi = item
                    .doi
                    .as_ref()
                    .is_some_and(|d| existing_dois.contains(&d.to_ascii_lowercase()));
                let dup_title = existing_titles.contains(&item.title.trim().to_ascii_lowercase());
                !dup_doi && !dup_title
            })
            .collect();
        items.truncate(15);

        let mut feed = RadarFeed {
            project_id: project_id.to_string(),
            query,
            refreshed_at: Utc::now().to_rfc3339(),
            items,
        };
        let _ = self.store.put_radar_cache(&feed);
        apply_radar_actions(&mut feed, &actions);
        Ok(feed)
    }

    pub fn dismiss_radar_paper(&self, project_id: &str, work_id: &str) -> Result<(), String> {
        self.store
            .set_radar_action(project_id, work_id, "dismissed")
    }

    /// Imports a recommended paper (PDF or landing page) straight into the cloud project library
    /// and marks it saved in the local recommendation history.
    pub async fn save_radar_paper(
        &self,
        project_id: &str,
        folder: &str,
        work_id: &str,
        paper_url: &str,
        title_hint: Option<&str>,
    ) -> Result<UploadOutcome, String> {
        let outcome = self
            .import_paper_from_url(project_id, folder, paper_url, title_hint)
            .await?;
        let _ = self.store.set_radar_action(project_id, work_id, "saved");
        Ok(outcome)
    }

    /// Batch-pins and downloads every paper (and PC translation if present) in a folder
    /// (or the entire project when `folder` is empty) for offline reading.
    pub async fn pin_folder(
        &self,
        project_id: &str,
        folder: &str,
        include_translations: bool,
    ) -> Result<BatchCacheOutcome, String> {
        let target_folder = folder.trim().replace('\\', "/");
        let papers: Vec<MobilePaper> = self
            .store
            .list_papers(project_id)?
            .into_iter()
            .filter(|p| {
                if target_folder.is_empty() {
                    true
                } else {
                    p.folder == target_folder || p.folder.starts_with(&format!("{target_folder}/"))
                }
            })
            .collect();

        let mut downloaded = 0usize;
        let mut already_cached = 0usize;
        let mut failed = 0usize;
        let mut total_bytes = 0u64;
        let mut errors = Vec::new();

        for paper in &papers {
            let was_orig_cached = paper.cached_original;
            match self
                .get_pdf_bytes(project_id, &paper.path, false, true)
                .await
            {
                Ok(bytes) => {
                    total_bytes += bytes.len() as u64;
                    if was_orig_cached {
                        already_cached += 1;
                    } else {
                        downloaded += 1;
                    }
                }
                Err(err) => {
                    failed += 1;
                    errors.push(format!("{}：{err}", paper.filename));
                    continue;
                }
            }
            if include_translations && paper.has_translation {
                if let Ok(bytes) = self
                    .get_pdf_bytes(project_id, &paper.path, true, true)
                    .await
                {
                    total_bytes += bytes.len() as u64;
                }
            }
        }

        Ok(BatchCacheOutcome {
            total: papers.len(),
            downloaded,
            already_cached,
            failed,
            total_bytes,
            errors,
        })
    }

    pub fn unpin_folder(&self, project_id: &str, folder: &str) -> Result<usize, String> {
        let target_folder = folder.trim().replace('\\', "/");
        let papers: Vec<MobilePaper> = self
            .store
            .list_papers(project_id)?
            .into_iter()
            .filter(|p| {
                p.pinned
                    && (target_folder.is_empty()
                        || p.folder == target_folder
                        || p.folder.starts_with(&format!("{target_folder}/")))
            })
            .collect();
        let mut count = 0usize;
        for paper in &papers {
            if paper.fingerprint.len() == 64 {
                let _ = self.store.set_blob_pinned(&paper.fingerprint, false);
                let trans_path = format!(".scientify/translations/{}.pdf", paper.fingerprint);
                if let Ok(Some(tr)) = self.store.get_entity(project_id, "library", &trans_path) {
                    if let Some(sha) = tr.hash.as_deref() {
                        let _ = self.store.set_blob_pinned(sha, false);
                    }
                }
                count += 1;
            }
        }
        Ok(count)
    }

    /// Wi-Fi pre-cache: warms the non-pinned LRU cache with recent papers (and their translations)
    /// up to `max_papers` and `max_bytes`.
    pub async fn precache_recent(
        &self,
        project_id: &str,
        max_papers: usize,
        max_bytes: u64,
    ) -> Result<BatchCacheOutcome, String> {
        let limit_papers = max_papers.clamp(1, 30);
        let limit_bytes = max_bytes.clamp(10 * 1024 * 1024, 512 * 1024 * 1024);
        let papers = self.store.list_papers(project_id)?;
        let mut downloaded = 0usize;
        let mut already_cached = 0usize;
        let mut failed = 0usize;
        let mut total_bytes = 0u64;
        let mut errors = Vec::new();
        let mut examined = 0usize;

        for paper in papers.iter().take(limit_papers) {
            if total_bytes >= limit_bytes {
                break;
            }
            examined += 1;
            let orig_cached = paper.cached_original;
            match self
                .get_pdf_bytes(project_id, &paper.path, false, false)
                .await
            {
                Ok(bytes) => {
                    if orig_cached {
                        already_cached += 1;
                    } else {
                        downloaded += 1;
                        total_bytes += bytes.len() as u64;
                    }
                }
                Err(err) => {
                    failed += 1;
                    errors.push(format!("{}：{err}", paper.filename));
                    continue;
                }
            }
            if paper.has_translation && !paper.cached_translation && total_bytes < limit_bytes {
                if let Ok(bytes) = self
                    .get_pdf_bytes(project_id, &paper.path, true, false)
                    .await
                {
                    total_bytes += bytes.len() as u64;
                }
            }
        }

        Ok(BatchCacheOutcome {
            total: examined,
            downloaded,
            already_cached,
            failed,
            total_bytes,
            errors,
        })
    }

    /// Checks whether a newer Android APK release is published or required by the sync server.
    pub async fn check_update(
        &self,
        current_version: &str,
        manifest_url: Option<&str>,
    ) -> Result<AppUpdateInfo, String> {
        let endpoint = self.store.endpoint()?;
        updater::check_app_update(current_version, &endpoint, manifest_url).await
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
        if let Some(pending) = self
            .store
            .get_outbox_by_key(project_id, "library", &note_path)?
        {
            let content = String::from_utf8(pending.payload)
                .map_err(|_| "笔记内容不是有效的 UTF-8 文本。")?;
            return Ok(MobileNote {
                project_id: project_id.to_string(),
                pdf_path: pdf_path.to_string(),
                note_path,
                content,
                revision: pending.base_revision,
                sync_state: pending.status,
            });
        }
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
                sync_state: "synced".into(),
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
            sync_state: "synced".into(),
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
        let (revision, sync_state) = self
            .push_or_queue(project_id, "library", &note_path, bytes, "text/markdown")
            .await?;
        Ok(MobileNote {
            project_id: project_id.to_string(),
            pdf_path: pdf_path.to_string(),
            note_path,
            content: content.to_string(),
            revision,
            sync_state,
        })
    }

    pub async fn read_paper_record(
        &self,
        project_id: &str,
        fingerprint: &str,
    ) -> Result<Value, String> {
        let rec_path = paper_record_path(fingerprint)?;
        if let Some(pending) = self
            .store
            .get_outbox_by_key(project_id, "library", &rec_path)?
        {
            return serde_json::from_slice(&pending.payload)
                .map_err(|_| "论文批注记录 JSON 格式无效。".into());
        }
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

    /// Saves paper highlights/record back to cloud; union-merges annotations by ID on conflict
    /// and queues into the local Outbox when offline so highlights are never lost.
    pub async fn save_paper_record(
        &self,
        project_id: &str,
        fingerprint: &str,
        record: Value,
    ) -> Result<Value, String> {
        let rec_path = paper_record_path(fingerprint)?;
        let bytes = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
        let base_revision = self.effective_base_revision(project_id, "library", &rec_path)?;
        match self
            .push_file_entity_classified(
                project_id,
                "library",
                &rec_path,
                base_revision,
                &bytes,
                "application/json",
            )
            .await
        {
            Ok(_) => {
                let _ = self
                    .store
                    .delete_outbox_by_key(project_id, "library", &rec_path);
                Ok(record)
            }
            Err(PushFailure::Conflict(_)) => {
                // Pull latest remote record and union-merge annotations by id automatically.
                let _ = self.sync_project_inner(project_id).await;
                let remote = self
                    .read_remote_paper_record(project_id, fingerprint)
                    .await
                    .unwrap_or_else(|_| json!({ "version": 1, "annotations": [] }));
                let merged = merge_paper_records(&remote, &record);
                let merged_bytes = serde_json::to_vec_pretty(&merged).map_err(|e| e.to_string())?;
                let latest_rev = self
                    .store
                    .get_entity(project_id, "library", &rec_path)?
                    .map(|e| e.revision)
                    .unwrap_or(0);
                match self
                    .push_file_entity_classified(
                        project_id,
                        "library",
                        &rec_path,
                        latest_rev,
                        &merged_bytes,
                        "application/json",
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = self
                            .store
                            .delete_outbox_by_key(project_id, "library", &rec_path);
                        Ok(merged)
                    }
                    Err(PushFailure::Network(msg)) | Err(PushFailure::Conflict(msg)) => {
                        self.store.enqueue_outbox(
                            project_id,
                            "library",
                            &rec_path,
                            "application/json",
                            latest_rev,
                            &merged_bytes,
                            "pending",
                            Some(&msg),
                        )?;
                        Ok(merged)
                    }
                    Err(PushFailure::Fatal(msg)) => Err(msg),
                }
            }
            Err(PushFailure::Network(msg)) => {
                self.store.enqueue_outbox(
                    project_id,
                    "library",
                    &rec_path,
                    "application/json",
                    base_revision,
                    &bytes,
                    "pending",
                    Some(&msg),
                )?;
                Ok(record)
            }
            Err(PushFailure::Fatal(msg)) => Err(msg),
        }
    }

    pub async fn read_doc(&self, project_id: &str, path: &str) -> Result<MobileDocument, String> {
        if let Some(pending) = self.store.get_outbox_by_key(project_id, "doc", path)? {
            let content: Value = serde_json::from_slice(&pending.payload)
                .map_err(|_| "文档内容格式无效。".to_string())?;
            let title = content["title"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| path.strip_suffix(".json").unwrap_or(path))
                .to_string();
            return Ok(MobileDocument {
                project_id: project_id.to_string(),
                path: path.to_string(),
                title,
                revision: pending.base_revision,
                content,
                sync_state: pending.status,
            });
        }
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
            sync_state: "synced".into(),
        })
    }

    pub async fn save_doc(
        &self,
        project_id: &str,
        path: &str,
        content: Value,
    ) -> Result<MobileDocument, String> {
        let bytes = serde_json::to_vec_pretty(&content).map_err(|e| e.to_string())?;
        let (revision, sync_state) = self
            .push_or_queue(project_id, "doc", path, &bytes, "application/json")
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
            revision,
            content,
            sync_state,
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
        self.upload_pdf_with_source(project_id, folder, filename, bytes, None)
            .await
    }

    async fn upload_pdf_with_source(
        &self,
        project_id: &str,
        folder: &str,
        filename: &str,
        bytes: &[u8],
        source_url: Option<String>,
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
        let sha = sha256_hex(bytes);
        let (revision, sync_state) = self
            .push_or_queue(project_id, "library", &path, bytes, "application/pdf")
            .await?;
        let _ = self.store.put_cached_blob(&sha, bytes, false);
        Ok(UploadOutcome {
            project_id: project_id.to_string(),
            path,
            fingerprint: sha,
            revision,
            source_url,
            sync_state,
        })
    }

    /// Imports a paper from an arXiv / OpenReview / ACL / direct PDF URL (or shared text snippet)
    /// into a project's cloud library so PC Capsio automatically picks it up and translates it.
    pub async fn import_paper_from_url(
        &self,
        project_id: &str,
        folder: &str,
        raw_input: &str,
        title_hint: Option<&str>,
    ) -> Result<UploadOutcome, String> {
        let fetched = import::fetch_paper_from_input(raw_input, title_hint).await?;
        self.upload_pdf_with_source(
            project_id,
            folder,
            &fetched.filename,
            &fetched.bytes,
            Some(fetched.source_url),
        )
        .await
    }

    /// Lists queued offline edits and conflicted entries with previews for user review.
    pub async fn list_outbox(&self) -> Result<Vec<OutboxItem>, String> {
        let rows = self.store.list_outbox()?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let local_preview = summarize_payload(&row.content_type, &row.payload);
            let remote_preview = if row.status == "conflict" {
                self.read_remote_preview(&row.project_id, &row.domain, &row.path, &row.content_type)
                    .await
            } else {
                None
            };
            items.push(OutboxItem {
                id: row.id,
                project_id: row.project_id,
                domain: row.domain,
                path: row.path,
                content_type: row.content_type,
                base_revision: row.base_revision,
                status: row.status,
                last_error: row.last_error,
                attempts: row.attempts,
                updated_at: row.updated_at,
                local_preview,
                remote_preview,
            });
        }
        Ok(items)
    }

    /// Retries all pending Outbox items. Auto-merges paper highlights on conflict and marks
    /// note/document conflicts for interactive resolution.
    pub async fn flush_outbox(&self) -> Result<OutboxFlushSummary, String> {
        self.flush_outbox_for(None).await
    }

    async fn flush_outbox_for(
        &self,
        project_filter: Option<&str>,
    ) -> Result<OutboxFlushSummary, String> {
        let rows = self.store.list_outbox()?;
        let mut pushed = 0usize;
        let mut merged = 0usize;
        let mut conflicts = 0usize;
        let mut remaining = 0usize;
        let mut errors = Vec::new();

        for row in rows {
            if let Some(pid) = project_filter {
                if row.project_id != pid {
                    continue;
                }
            }
            if row.status == "conflict" {
                conflicts += 1;
                remaining += 1;
                continue;
            }
            match self.retry_outbox_row(&row).await {
                RetryOutcome::Pushed => {
                    self.store.delete_outbox(row.id)?;
                    pushed += 1;
                }
                RetryOutcome::Merged => {
                    self.store.delete_outbox(row.id)?;
                    merged += 1;
                }
                RetryOutcome::Conflict(msg) => {
                    self.store
                        .mark_outbox_attempt(row.id, "conflict", Some(&msg))?;
                    conflicts += 1;
                    remaining += 1;
                }
                RetryOutcome::Pending(msg) => {
                    self.store
                        .mark_outbox_attempt(row.id, "pending", Some(&msg))?;
                    remaining += 1;
                    errors.push(format!("{}：{msg}", row.path));
                }
            }
        }
        Ok(OutboxFlushSummary {
            pushed,
            merged,
            conflicts,
            remaining,
            errors,
        })
    }

    /// Resolves a conflicted (or pending) Outbox entry using `"keep_local"`, `"keep_remote"`,
    /// or `"keep_both"`.
    pub async fn resolve_conflict(
        &self,
        outbox_id: i64,
        strategy: &str,
    ) -> Result<OutboxFlushSummary, String> {
        let row = self
            .store
            .get_outbox(outbox_id)?
            .ok_or_else(|| "该离线待同步项已不存在。".to_string())?;
        // Ensure we hold the latest server revision before resolving.
        let _ = self.sync_project_inner(&row.project_id).await;
        let latest_rev = self
            .store
            .get_entity(&row.project_id, &row.domain, &row.path)?
            .map(|e| e.revision)
            .unwrap_or(0);

        match strategy {
            "keep_remote" => {
                self.store.delete_outbox(row.id)?;
            }
            "keep_local" => {
                self.push_file_entity(
                    &row.project_id,
                    &row.domain,
                    &row.path,
                    latest_rev,
                    &row.payload,
                    &row.content_type,
                )
                .await?;
                self.store.delete_outbox(row.id)?;
            }
            "keep_both" => {
                if row.domain == "library"
                    && row.path.starts_with(".scientify/papers/")
                    && row.path.ends_with(".json")
                {
                    let remote_bytes = self
                        .read_remote_bytes(&row.project_id, &row.domain, &row.path)
                        .await
                        .unwrap_or_else(|| b"{}".to_vec());
                    let remote: Value =
                        serde_json::from_slice(&remote_bytes).unwrap_or_else(|_| json!({}));
                    let local: Value =
                        serde_json::from_slice(&row.payload).unwrap_or_else(|_| json!({}));
                    let merged = merge_paper_records(&remote, &local);
                    let bytes = serde_json::to_vec_pretty(&merged).map_err(|e| e.to_string())?;
                    self.push_file_entity(
                        &row.project_id,
                        &row.domain,
                        &row.path,
                        latest_rev,
                        &bytes,
                        "application/json",
                    )
                    .await?;
                } else if row.content_type == "text/markdown" {
                    let remote_text = self
                        .read_remote_bytes(&row.project_id, &row.domain, &row.path)
                        .await
                        .and_then(|b| String::from_utf8(b).ok())
                        .unwrap_or_default();
                    let local_text = String::from_utf8_lossy(&row.payload);
                    let stamp = Utc::now().format("%Y-%m-%d %H:%M");
                    let merged = format!(
                        "{}\n\n---\n\n> 移动端离线修改副本（{stamp} UTC）\n\n{}\n",
                        remote_text.trim_end(),
                        local_text.trim()
                    );
                    self.push_file_entity(
                        &row.project_id,
                        &row.domain,
                        &row.path,
                        latest_rev,
                        merged.as_bytes(),
                        "text/markdown",
                    )
                    .await?;
                } else if row.domain == "doc" && row.path.ends_with(".json") {
                    // Save local copy as a sibling conflict document while keeping the remote doc intact.
                    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
                    let stem = row.path.strip_suffix(".json").unwrap_or(&row.path);
                    let copy_path = format!("{stem}-mobile-{stamp}.json");
                    let mut copy_doc: Value = serde_json::from_slice(&row.payload)
                        .unwrap_or_else(|_| json!({ "title": "冲突副本" }));
                    if let Some(obj) = copy_doc.as_object_mut() {
                        let base_title = obj
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("文档")
                            .to_string();
                        obj.insert(
                            "title".into(),
                            Value::String(format!("{base_title}（移动端冲突副本）")),
                        );
                    }
                    let copy_bytes =
                        serde_json::to_vec_pretty(&copy_doc).map_err(|e| e.to_string())?;
                    self.push_file_entity(
                        &row.project_id,
                        "doc",
                        &copy_path,
                        0,
                        &copy_bytes,
                        "application/json",
                    )
                    .await?;
                } else {
                    self.push_file_entity(
                        &row.project_id,
                        &row.domain,
                        &row.path,
                        latest_rev,
                        &row.payload,
                        &row.content_type,
                    )
                    .await?;
                }
                self.store.delete_outbox(row.id)?;
            }
            _ => return Err("不支持的冲突解决方式。".into()),
        }

        let remaining_rows = self.store.list_outbox()?;
        let conflicts = remaining_rows
            .iter()
            .filter(|r| r.status == "conflict")
            .count();
        Ok(OutboxFlushSummary {
            pushed: if strategy == "keep_remote" { 0 } else { 1 },
            merged: usize::from(strategy == "keep_both"),
            conflicts,
            remaining: remaining_rows.len(),
            errors: Vec::new(),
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

    fn effective_base_revision(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
    ) -> Result<u64, String> {
        if let Some(existing) = self.store.get_outbox_by_key(project_id, domain, path)? {
            return Ok(existing.base_revision);
        }
        Ok(self
            .store
            .get_entity(project_id, domain, path)?
            .map(|e| e.revision)
            .unwrap_or(0))
    }

    async fn read_remote_bytes(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
    ) -> Option<Vec<u8>> {
        let entity = self
            .store
            .get_entity(project_id, domain, path)
            .ok()
            .flatten()
            .filter(|e| !e.deleted)?;
        self.fetch_entity_bytes(&entity).await.ok()
    }

    async fn read_remote_paper_record(
        &self,
        project_id: &str,
        fingerprint: &str,
    ) -> Result<Value, String> {
        let rec_path = paper_record_path(fingerprint)?;
        let Some(bytes) = self
            .read_remote_bytes(project_id, "library", &rec_path)
            .await
        else {
            return Ok(json!({ "version": 1, "annotations": [] }));
        };
        serde_json::from_slice(&bytes).map_err(|_| "论文批注记录 JSON 格式无效。".into())
    }

    async fn read_remote_preview(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
        content_type: &str,
    ) -> Option<String> {
        let bytes = self.read_remote_bytes(project_id, domain, path).await?;
        Some(summarize_payload(content_type, &bytes))
    }

    async fn push_or_queue(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
        bytes: &[u8],
        content_type: &str,
    ) -> Result<(u64, String), String> {
        let base_revision = self.effective_base_revision(project_id, domain, path)?;
        match self
            .push_file_entity_classified(
                project_id,
                domain,
                path,
                base_revision,
                bytes,
                content_type,
            )
            .await
        {
            Ok(entity) => {
                let _ = self.store.delete_outbox_by_key(project_id, domain, path);
                Ok((entity.revision, "synced".into()))
            }
            Err(PushFailure::Conflict(msg)) => {
                let _ = self.sync_project_inner(project_id).await;
                self.store.enqueue_outbox(
                    project_id,
                    domain,
                    path,
                    content_type,
                    base_revision,
                    bytes,
                    "conflict",
                    Some(&msg),
                )?;
                Ok((base_revision, "conflict".into()))
            }
            Err(PushFailure::Network(msg)) => {
                self.store.enqueue_outbox(
                    project_id,
                    domain,
                    path,
                    content_type,
                    base_revision,
                    bytes,
                    "pending",
                    Some(&msg),
                )?;
                Ok((base_revision, "pending".into()))
            }
            Err(PushFailure::Fatal(msg)) => Err(msg),
        }
    }

    async fn retry_outbox_row(&self, row: &OutboxRow) -> RetryOutcome {
        match self
            .push_file_entity_classified(
                &row.project_id,
                &row.domain,
                &row.path,
                row.base_revision,
                &row.payload,
                &row.content_type,
            )
            .await
        {
            Ok(_) => RetryOutcome::Pushed,
            Err(PushFailure::Conflict(msg)) => {
                let _ = self.sync_project_inner(&row.project_id).await;
                if row.domain == "library"
                    && row.path.starts_with(".scientify/papers/")
                    && row.path.ends_with(".json")
                {
                    if let (Some(remote_bytes), Ok(local)) = (
                        self.read_remote_bytes(&row.project_id, &row.domain, &row.path)
                            .await,
                        serde_json::from_slice::<Value>(&row.payload),
                    ) {
                        let remote: Value =
                            serde_json::from_slice(&remote_bytes).unwrap_or_else(|_| json!({}));
                        let merged = merge_paper_records(&remote, &local);
                        if let Ok(bytes) = serde_json::to_vec_pretty(&merged) {
                            let latest_rev = self
                                .store
                                .get_entity(&row.project_id, &row.domain, &row.path)
                                .ok()
                                .flatten()
                                .map(|e| e.revision)
                                .unwrap_or(0);
                            if self
                                .push_file_entity_classified(
                                    &row.project_id,
                                    &row.domain,
                                    &row.path,
                                    latest_rev,
                                    &bytes,
                                    "application/json",
                                )
                                .await
                                .is_ok()
                            {
                                return RetryOutcome::Merged;
                            }
                        }
                    }
                }
                RetryOutcome::Conflict(msg)
            }
            Err(PushFailure::Network(msg)) | Err(PushFailure::Fatal(msg)) => {
                RetryOutcome::Pending(msg)
            }
        }
    }

    async fn push_file_entity(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
        base_revision: u64,
        bytes: &[u8],
        content_type: &str,
    ) -> Result<SyncEntity, String> {
        self.push_file_entity_classified(
            project_id,
            domain,
            path,
            base_revision,
            bytes,
            content_type,
        )
        .await
        .map_err(|failure| match failure {
            PushFailure::Conflict(m) | PushFailure::Network(m) | PushFailure::Fatal(m) => m,
        })
    }

    async fn push_file_entity_classified(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
        base_revision: u64,
        bytes: &[u8],
        content_type: &str,
    ) -> Result<SyncEntity, PushFailure> {
        let (blob_id, sha) = self
            .client
            .upload_blob(project_id, bytes, content_type)
            .await
            .map_err(classify_error)?;
        let device_id = self.store.client_id().map_err(PushFailure::Fatal)?;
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
            .await
            .map_err(classify_error)?;
        if let Some(rejected) = result["rejected"].as_array().and_then(|arr| arr.first()) {
            let msg = rejected["message"]
                .as_str()
                .unwrap_or("同步冲突：远程内容已更新，请先解决冲突。");
            return Err(PushFailure::Conflict(msg.to_string()));
        }
        let accepted = result["accepted"]
            .as_array()
            .and_then(|arr| arr.first())
            .ok_or_else(|| PushFailure::Fatal("服务器未确认变更结果。".to_string()))?;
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
        self.store
            .upsert_single_entity(project_id, &entity)
            .map_err(PushFailure::Fatal)?;
        Ok(entity)
    }
}

enum PushFailure {
    Conflict(String),
    Network(String),
    Fatal(String),
}

enum RetryOutcome {
    Pushed,
    Merged,
    Conflict(String),
    Pending(String),
}

fn classify_error(err: String) -> PushFailure {
    let lower = err.to_ascii_lowercase();
    if err.contains("冲突")
        || err.contains("远程内容已更新")
        || lower.contains("conflict")
        || lower.contains("409")
    {
        return PushFailure::Conflict(err);
    }
    if err.contains("无法连接")
        || err.contains("网络")
        || err.contains("超时")
        || err.contains("上传文件到云端失败")
        || lower.contains("timed out")
        || lower.contains("dns")
        || lower.contains("connect")
        || lower.contains("connection")
        || lower.contains("http 5")
    {
        return PushFailure::Network(err);
    }
    PushFailure::Fatal(err)
}

fn summarize_payload(content_type: &str, bytes: &[u8]) -> String {
    if content_type == "application/pdf" {
        return format!("PDF 文件（{} KB）", (bytes.len() / 1024).max(1));
    }
    if content_type == "application/json" {
        if let Ok(val) = serde_json::from_slice::<Value>(bytes) {
            if let Some(title) = val["title"].as_str().filter(|s| !s.trim().is_empty()) {
                let text = extract_json_text(&val["content"]);
                return truncate_chars(&format!("{title}\n{text}"), 220);
            }
            if let Some(arr) = val["annotations"].as_array() {
                return format!("论文批注记录（{} 条高亮）", arr.len());
            }
        }
    }
    let text = String::from_utf8_lossy(bytes);
    truncate_chars(text.trim(), 220)
}

fn extract_json_text(node: &Value) -> String {
    let mut parts = Vec::new();
    fn walk(value: &Value, out: &mut Vec<String>) {
        if let Some(text) = value.get("text").and_then(Value::as_str) {
            out.push(text.to_string());
        }
        if let Some(children) = value.get("content").and_then(Value::as_array) {
            for child in children {
                walk(child, out);
            }
        }
    }
    walk(node, &mut parts);
    parts.join(" ")
}

fn truncate_chars(text: &str, max: usize) -> String {
    let mut chars = text.chars();
    let taken: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

fn apply_radar_actions(feed: &mut RadarFeed, actions: &std::collections::HashMap<String, String>) {
    feed.items
        .retain(|item| actions.get(&item.id).map(String::as_str) != Some("dismissed"));
    for item in &mut feed.items {
        if actions.get(&item.id).map(String::as_str) == Some("saved") {
            item.saved = true;
        }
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
