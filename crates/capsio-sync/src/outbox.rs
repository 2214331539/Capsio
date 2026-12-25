//! Outbox retry queue, conflict resolution, and classified entity push operations.

use crate::helpers::{merge_paper_records, paper_record_path, summarize_payload};
use crate::store::OutboxRow;
use crate::types::{OutboxFlushSummary, OutboxItem, SyncEntity};
use crate::MobileSyncEngine;
use chrono::Utc;
use serde_json::{json, Value};

pub(crate) enum PushFailure {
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

impl MobileSyncEngine {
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

    pub(crate) async fn flush_outbox_for(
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

    pub(crate) async fn fetch_entity_bytes(&self, entity: &SyncEntity) -> Result<Vec<u8>, String> {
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

    pub(crate) fn effective_base_revision(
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

    pub(crate) async fn read_remote_paper_record(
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

    pub(crate) async fn push_or_queue(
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

    pub(crate) async fn push_file_entity_classified(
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
