//! Content operations on `MobileSyncEngine`: radar, pinning, PDFs, notes, records, docs, and AI.

use crate::client::sha256_hex;
use crate::helpers::{
    apply_radar_actions, merge_paper_records, normalize_folder, paper_record_path,
    sanitize_pdf_name, sidecar_note_path,
};
use crate::outbox::PushFailure;
use crate::types::{
    AppUpdateInfo, BatchCacheOutcome, CacheStats, ChatMessage, ChatReply, MobileDocSummary,
    MobileDocument, MobileExperimentBoard, MobileNote, MobilePaper, OfficialModelCatalog,
    RadarFeed, UploadOutcome,
};
use crate::{import, radar, updater, MobileSyncEngine, PDF_LIMIT_BYTES};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashSet;

impl MobileSyncEngine {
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
}
