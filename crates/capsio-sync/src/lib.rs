//! Shared Capsio mobile/cloud sync engine: authentication, domain-scoped incremental sync,
//! on-demand PDF/translation streaming with LRU cache, note/highlight/document editing, and
//! official AI gateway access.

pub mod client;
mod content;
mod helpers;
pub mod import;
mod outbox;
pub mod radar;
pub mod store;
pub mod types;
pub mod updater;

pub use helpers::merge_paper_records;

use crate::client::CloudClient;
use crate::store::SyncStore;
use crate::types::{
    AuthSession, CloudProject, OutboxFlushSummary, SyncSummary, UserProfile, MOBILE_DOMAINS,
};
use chrono::Utc;
use helpers::is_tiny_metadata_entity;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;

pub(crate) const TINY_METADATA_LIMIT: u64 = 512 * 1024;
const PULL_PAGE_LIMIT: u64 = 500;
pub(crate) const PDF_LIMIT_BYTES: usize = 150 * 1024 * 1024;

pub struct MobileSyncEngine {
    pub(crate) store: Arc<SyncStore>,
    pub(crate) client: CloudClient,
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

    pub(crate) async fn sync_project_inner(
        &self,
        project_id: &str,
    ) -> Result<(usize, usize), String> {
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
}
