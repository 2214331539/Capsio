//! Local SQLite persistence for mobile metadata indexing, auth state, reading progress,
//! and LRU on-demand blob cache management.

use crate::types::{
    AuthTokens, CacheStats, CloudProject, MetricPoint, MobileDocSummary, MobileExperiment,
    MobileExperimentBoard, MobilePaper, MobileRun, RadarFeed, ReadingProgress, SyncEntity,
    DEFAULT_ENDPOINT,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub const DEFAULT_CACHE_LIMIT_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB

#[derive(Clone, Debug)]
pub struct OutboxRow {
    pub id: i64,
    pub project_id: String,
    pub domain: String,
    pub path: String,
    pub content_type: String,
    pub base_revision: u64,
    pub payload: Vec<u8>,
    pub status: String,
    pub last_error: Option<String>,
    pub attempts: u32,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct SyncStore {
    root: PathBuf,
    blobs_dir: PathBuf,
    conn: Mutex<Connection>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn db_err(error: impl std::fmt::Display) -> String {
    format!("本地同步库错误：{error}")
}

impl SyncStore {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, String> {
        let root = root.as_ref().to_path_buf();
        let blobs_dir = root.join("blobs");
        fs::create_dir_all(&blobs_dir).map_err(db_err)?;
        let conn = Connection::open(root.join("mobile-sync.sqlite")).map_err(db_err)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS kv (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS projects (
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               role TEXT NOT NULL DEFAULT 'owner',
               owner_id TEXT,
               color TEXT,
               description TEXT,
               change_seq INTEGER NOT NULL DEFAULT 0,
               cursor INTEGER NOT NULL DEFAULT 0,
               updated_at TEXT,
               synced_at TEXT
             );
             CREATE TABLE IF NOT EXISTS entities (
               project_id TEXT NOT NULL,
               domain TEXT NOT NULL,
               path TEXT NOT NULL,
               revision INTEGER NOT NULL,
               change_seq INTEGER NOT NULL,
               deleted INTEGER NOT NULL DEFAULT 0,
               hash TEXT,
               size_bytes INTEGER,
               blob_id TEXT,
               content TEXT,
               updated_at TEXT,
               PRIMARY KEY (project_id, domain, path)
             );
             CREATE INDEX IF NOT EXISTS idx_entities_proj_domain
               ON entities(project_id, domain, deleted);
             CREATE TABLE IF NOT EXISTS blob_cache (
               sha256 TEXT PRIMARY KEY,
               size_bytes INTEGER NOT NULL,
               last_accessed_at INTEGER NOT NULL,
               pinned INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS reading_progress (
               paper_key TEXT PRIMARY KEY,
               page INTEGER NOT NULL,
               ratio REAL NOT NULL DEFAULT 0,
               mode TEXT NOT NULL DEFAULT 'original',
               updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS outbox (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               project_id TEXT NOT NULL,
               domain TEXT NOT NULL,
               path TEXT NOT NULL,
               content_type TEXT NOT NULL,
               base_revision INTEGER NOT NULL DEFAULT 0,
               payload BLOB NOT NULL,
               status TEXT NOT NULL DEFAULT 'pending',
               last_error TEXT,
               attempts INTEGER NOT NULL DEFAULT 0,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL,
               UNIQUE(project_id, domain, path)
             );
             CREATE TABLE IF NOT EXISTS radar_cache (
               project_id TEXT PRIMARY KEY,
               query TEXT NOT NULL,
               refreshed_at TEXT NOT NULL,
               payload TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS radar_actions (
               project_id TEXT NOT NULL,
               work_id TEXT NOT NULL,
               action TEXT NOT NULL,
               updated_at INTEGER NOT NULL,
               PRIMARY KEY (project_id, work_id)
             );",
        )
        .map_err(db_err)?;
        Ok(Self {
            root,
            blobs_dir,
            conn: Mutex::new(conn),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn blob_path(&self, sha256: &str) -> Result<PathBuf, String> {
        if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("缓存文件指纹无效。".into());
        }
        Ok(self.blobs_dir.join(format!("{sha256}.bin")))
    }

    pub fn get_kv(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.query_row("SELECT value FROM kv WHERE key = ?1", params![key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(db_err)
    }

    pub fn set_kv(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn delete_kv(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute("DELETE FROM kv WHERE key = ?1", params![key])
            .map_err(db_err)?;
        Ok(())
    }

    pub fn client_id(&self) -> Result<String, String> {
        if let Some(id) = self.get_kv("client_id")? {
            if !id.is_empty() {
                return Ok(id);
            }
        }
        let id = Uuid::new_v4().to_string();
        self.set_kv("client_id", &id)?;
        Ok(id)
    }

    pub fn endpoint(&self) -> Result<String, String> {
        Ok(self
            .get_kv("endpoint")?
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_ENDPOINT.to_string()))
    }

    pub fn set_endpoint(&self, endpoint: &str) -> Result<(), String> {
        self.set_kv("endpoint", endpoint)
    }

    pub fn cache_limit_bytes(&self) -> Result<u64, String> {
        Ok(self
            .get_kv("cache_limit_bytes")?
            .and_then(|raw| raw.parse::<u64>().ok())
            .filter(|&v| v >= 64 * 1024 * 1024)
            .unwrap_or(DEFAULT_CACHE_LIMIT_BYTES))
    }

    pub fn get_auth(&self) -> Result<Option<AuthTokens>, String> {
        match self.get_kv("auth_tokens")? {
            Some(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|_| "本地登录凭证损坏，请重新登录。".into()),
            None => Ok(None),
        }
    }

    pub fn set_auth(&self, tokens: &AuthTokens) -> Result<(), String> {
        let raw = serde_json::to_string(tokens).map_err(db_err)?;
        self.set_kv("auth_tokens", &raw)
    }

    pub fn clear_auth_and_user_data(&self) -> Result<(), String> {
        self.delete_kv("auth_tokens")?;
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute_batch(
            "DELETE FROM projects;
             DELETE FROM entities;
             DELETE FROM reading_progress;",
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn upsert_projects(&self, remote: &[CloudProject]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        for project in remote {
            tx.execute(
                "INSERT INTO projects(id, name, role, owner_id, change_seq, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   role = excluded.role,
                   owner_id = excluded.owner_id,
                   change_seq = excluded.change_seq,
                   updated_at = excluded.updated_at",
                params![
                    project.id,
                    project.name,
                    project.role,
                    project.owner_id,
                    project.change_seq as i64,
                    project.updated_at
                ],
            )
            .map_err(db_err)?;
        }
        // Remove projects the user is no longer a member of.
        if remote.is_empty() {
            tx.execute("DELETE FROM projects", []).map_err(db_err)?;
            tx.execute("DELETE FROM entities", []).map_err(db_err)?;
        } else {
            let placeholders = (1..=remote.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(",");
            let ids: Vec<&dyn rusqlite::ToSql> = remote
                .iter()
                .map(|p| &p.id as &dyn rusqlite::ToSql)
                .collect();
            tx.execute(
                &format!("DELETE FROM projects WHERE id NOT IN ({placeholders})"),
                ids.as_slice(),
            )
            .map_err(db_err)?;
            tx.execute(
                &format!("DELETE FROM entities WHERE project_id NOT IN ({placeholders})"),
                ids.as_slice(),
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }

    pub fn list_projects(&self) -> Result<Vec<CloudProject>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, role, owner_id, color, description, change_seq, cursor, updated_at, synced_at
                   FROM projects
                  ORDER BY COALESCE(updated_at, '') DESC, name ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok(CloudProject {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    role: row.get(2)?,
                    owner_id: row.get(3)?,
                    color: row.get(4)?,
                    description: row.get(5)?,
                    change_seq: row.get::<_, i64>(6)?.max(0) as u64,
                    cursor: row.get::<_, i64>(7)?.max(0) as u64,
                    updated_at: row.get(8)?,
                    synced_at: row.get(9)?,
                })
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn project_cursor(&self, project_id: &str) -> Result<u64, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let cursor: Option<i64> = conn
            .query_row(
                "SELECT cursor FROM projects WHERE id = ?1",
                params![project_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        Ok(cursor.unwrap_or(0).max(0) as u64)
    }

    pub fn apply_entities(
        &self,
        project_id: &str,
        entities: &[SyncEntity],
        next_cursor: u64,
        synced_at: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        for entity in entities {
            let content_raw = entity
                .content
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(db_err)?;
            tx.execute(
                "INSERT INTO entities(
                   project_id, domain, path, revision, change_seq, deleted,
                   hash, size_bytes, blob_id, content, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(project_id, domain, path) DO UPDATE SET
                   revision = excluded.revision,
                   change_seq = excluded.change_seq,
                   deleted = excluded.deleted,
                   hash = excluded.hash,
                   size_bytes = excluded.size_bytes,
                   blob_id = excluded.blob_id,
                   content = excluded.content,
                   updated_at = excluded.updated_at",
                params![
                    project_id,
                    entity.domain,
                    entity.path,
                    entity.revision as i64,
                    entity.change_seq as i64,
                    if entity.deleted { 1 } else { 0 },
                    entity.hash,
                    entity.size.map(|v| v as i64),
                    entity.blob_id,
                    content_raw,
                    entity.updated_at,
                ],
            )
            .map_err(db_err)?;

            // Mirror project metadata record onto the projects table for quick UI display.
            if entity.domain == "project" && entity.path == "meta" && !entity.deleted {
                if let Some(meta) = &entity.content {
                    let name = meta["name"].as_str().filter(|s| !s.trim().is_empty());
                    let color = meta["color"].as_str();
                    let description = meta["description"].as_str();
                    if let Some(name) = name {
                        tx.execute(
                            "UPDATE projects SET name = ?2, color = COALESCE(?3, color), description = COALESCE(?4, description) WHERE id = ?1",
                            params![project_id, name, color, description],
                        )
                        .map_err(db_err)?;
                    } else {
                        tx.execute(
                            "UPDATE projects SET color = COALESCE(?2, color), description = COALESCE(?3, description) WHERE id = ?1",
                            params![project_id, color, description],
                        )
                        .map_err(db_err)?;
                    }
                }
            }
        }
        tx.execute(
            "UPDATE projects SET cursor = ?2, synced_at = ?3 WHERE id = ?1",
            params![project_id, next_cursor as i64, synced_at],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    pub fn get_entity(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
    ) -> Result<Option<SyncEntity>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.query_row(
            "SELECT domain, path, revision, change_seq, deleted, hash, size_bytes, blob_id, content, updated_at
               FROM entities
              WHERE project_id = ?1 AND domain = ?2 AND path = ?3",
            params![project_id, domain, path],
            row_to_entity,
        )
        .optional()
        .map_err(db_err)
    }

    pub fn list_active_entities(
        &self,
        project_id: &str,
        domain: &str,
    ) -> Result<Vec<SyncEntity>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let mut stmt = conn
            .prepare(
                "SELECT domain, path, revision, change_seq, deleted, hash, size_bytes, blob_id, content, updated_at
                   FROM entities
                  WHERE project_id = ?1 AND domain = ?2 AND deleted = 0
                  ORDER BY path ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![project_id, domain], row_to_entity)
            .map_err(db_err)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn upsert_single_entity(
        &self,
        project_id: &str,
        entity: &SyncEntity,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let content_raw = entity
            .content
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(db_err)?;
        conn.execute(
            "INSERT INTO entities(
               project_id, domain, path, revision, change_seq, deleted,
               hash, size_bytes, blob_id, content, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(project_id, domain, path) DO UPDATE SET
               revision = excluded.revision,
               change_seq = excluded.change_seq,
               deleted = excluded.deleted,
               hash = excluded.hash,
               size_bytes = excluded.size_bytes,
               blob_id = excluded.blob_id,
               content = excluded.content,
               updated_at = excluded.updated_at",
            params![
                project_id,
                entity.domain,
                entity.path,
                entity.revision as i64,
                entity.change_seq as i64,
                if entity.deleted { 1 } else { 0 },
                entity.hash,
                entity.size.map(|v| v as i64),
                entity.blob_id,
                content_raw,
                entity.updated_at,
            ],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// Reads cached blob bytes if present on disk, updating LRU access timestamp.
    pub fn read_cached_blob(&self, sha256: &str) -> Result<Option<Vec<u8>>, String> {
        let file = self.blob_path(sha256)?;
        if !file.is_file() {
            return Ok(None);
        }
        let bytes = fs::read(&file).map_err(db_err)?;
        let conn = self.conn.lock().map_err(db_err)?;
        let _ = conn.execute(
            "UPDATE blob_cache SET last_accessed_at = ?2 WHERE sha256 = ?1",
            params![sha256, now_ms()],
        );
        Ok(Some(bytes))
    }

    /// Writes verified blob bytes to disk, records it in `blob_cache`, and enforces LRU budget.
    pub fn put_cached_blob(&self, sha256: &str, bytes: &[u8], pinned: bool) -> Result<(), String> {
        let file = self.blob_path(sha256)?;
        let tmp = self.blobs_dir.join(format!("{}.tmp", Uuid::new_v4()));
        fs::write(&tmp, bytes).map_err(db_err)?;
        if let Err(error) = fs::rename(&tmp, &file) {
            let _ = fs::remove_file(&tmp);
            return Err(db_err(error));
        }
        {
            let conn = self.conn.lock().map_err(db_err)?;
            conn.execute(
                "INSERT INTO blob_cache(sha256, size_bytes, last_accessed_at, pinned)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(sha256) DO UPDATE SET
                   size_bytes = excluded.size_bytes,
                   last_accessed_at = excluded.last_accessed_at,
                   pinned = MAX(blob_cache.pinned, excluded.pinned)",
                params![
                    sha256,
                    bytes.len() as i64,
                    now_ms(),
                    if pinned { 1 } else { 0 }
                ],
            )
            .map_err(db_err)?;
        }
        self.evict_lru()?;
        Ok(())
    }

    pub fn set_blob_pinned(&self, sha256: &str, pinned: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "UPDATE blob_cache SET pinned = ?2, last_accessed_at = ?3 WHERE sha256 = ?1",
            params![sha256, if pinned { 1 } else { 0 }, now_ms()],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn is_blob_cached(&self, sha256: &str) -> Result<(bool, bool), String> {
        let file = self.blob_path(sha256)?;
        if !file.is_file() {
            return Ok((false, false));
        }
        let conn = self.conn.lock().map_err(db_err)?;
        let pinned: Option<i64> = conn
            .query_row(
                "SELECT pinned FROM blob_cache WHERE sha256 = ?1",
                params![sha256],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        Ok((pinned.is_some(), pinned.unwrap_or(0) != 0))
    }

    pub fn evict_lru(&self) -> Result<(), String> {
        let limit = self.cache_limit_bytes()?;
        let to_remove: Vec<String> = {
            let conn = self.conn.lock().map_err(db_err)?;
            let total: i64 = conn
                .query_row(
                    "SELECT COALESCE(SUM(size_bytes), 0) FROM blob_cache",
                    [],
                    |row| row.get(0),
                )
                .map_err(db_err)?;
            if (total.max(0) as u64) <= limit {
                return Ok(());
            }
            let mut overflow = (total as u64) - limit;
            let mut stmt = conn
                .prepare(
                    "SELECT sha256, size_bytes FROM blob_cache
                      WHERE pinned = 0
                      ORDER BY last_accessed_at ASC",
                )
                .map_err(db_err)?;
            let mut victims = Vec::new();
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(db_err)?;
            for item in rows {
                let (sha, size) = item.map_err(db_err)?;
                victims.push(sha);
                let sz = size.max(0) as u64;
                if sz >= overflow {
                    break;
                }
                overflow -= sz;
            }
            for sha in &victims {
                let _ = conn.execute("DELETE FROM blob_cache WHERE sha256 = ?1", params![sha]);
            }
            victims
        };
        for sha in to_remove {
            if let Ok(path) = self.blob_path(&sha) {
                let _ = fs::remove_file(path);
            }
        }
        Ok(())
    }

    pub fn cache_stats(&self) -> Result<CacheStats, String> {
        let limit_bytes = self.cache_limit_bytes()?;
        let conn = self.conn.lock().map_err(db_err)?;
        let (total, pinned, count): (i64, i64, i64) = conn
            .query_row(
                "SELECT COALESCE(SUM(size_bytes), 0),
                        COALESCE(SUM(CASE WHEN pinned != 0 THEN size_bytes ELSE 0 END), 0),
                        COUNT(*)
                   FROM blob_cache",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(db_err)?;
        Ok(CacheStats {
            total_bytes: total.max(0) as u64,
            pinned_bytes: pinned.max(0) as u64,
            item_count: count.max(0) as usize,
            limit_bytes,
        })
    }

    pub fn clear_cache(&self, keep_pinned: bool) -> Result<CacheStats, String> {
        let victims: Vec<String> = {
            let conn = self.conn.lock().map_err(db_err)?;
            let sql = if keep_pinned {
                "SELECT sha256 FROM blob_cache WHERE pinned = 0"
            } else {
                "SELECT sha256 FROM blob_cache"
            };
            let mut stmt = conn.prepare(sql).map_err(db_err)?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(db_err)?;
            let mut list = Vec::new();
            for row in rows {
                list.push(row.map_err(db_err)?);
            }
            if keep_pinned {
                conn.execute("DELETE FROM blob_cache WHERE pinned = 0", [])
                    .map_err(db_err)?;
            } else {
                conn.execute("DELETE FROM blob_cache", []).map_err(db_err)?;
            }
            list
        };
        for sha in victims {
            if let Ok(path) = self.blob_path(&sha) {
                let _ = fs::remove_file(path);
            }
        }
        self.cache_stats()
    }

    pub fn save_reading_progress(
        &self,
        paper_key: &str,
        page: u32,
        ratio: f64,
        mode: &str,
    ) -> Result<(), String> {
        let mode = if mode == "translation" {
            "translation"
        } else {
            "original"
        };
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "INSERT INTO reading_progress(paper_key, page, ratio, mode, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(paper_key) DO UPDATE SET
               page = excluded.page,
               ratio = excluded.ratio,
               mode = excluded.mode,
               updated_at = excluded.updated_at",
            params![
                paper_key,
                page as i64,
                ratio.clamp(0.0, 1.0),
                mode,
                now_ms()
            ],
        )
        .map_err(db_err)?;
        Ok(())
    }

    fn all_progress(&self) -> Result<HashMap<String, ReadingProgress>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let mut stmt = conn
            .prepare("SELECT paper_key, page, ratio, mode, updated_at FROM reading_progress")
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    ReadingProgress {
                        page: row.get::<_, i64>(1)?.max(1) as u32,
                        ratio: row.get::<_, f64>(2)?.clamp(0.0, 1.0),
                        mode: row.get(3)?,
                        updated_at: row.get(4)?,
                    },
                ))
            })
            .map_err(db_err)?;
        let mut out = HashMap::new();
        for item in rows {
            let (k, v) = item.map_err(db_err)?;
            out.insert(k, v);
        }
        Ok(out)
    }

    /// Joins `library` entities, cached `.scientify/papers/<hash>.json` metadata,
    /// `.scientify/translations/<hash>.pdf` translations, sidecar notes, and cache flags.
    pub fn list_papers(&self, project_id: &str) -> Result<Vec<MobilePaper>, String> {
        let entities = self.list_active_entities(project_id, "library")?;
        let progress_map = self.all_progress()?;

        let mut translations: HashMap<String, &SyncEntity> = HashMap::new();
        let mut records: HashMap<String, &SyncEntity> = HashMap::new();
        let mut notes: HashMap<String, &SyncEntity> = HashMap::new();
        let mut pdfs: Vec<&SyncEntity> = Vec::new();

        for entity in &entities {
            if let Some(rest) = entity.path.strip_prefix(".scientify/translations/") {
                if let Some(fp) = rest.strip_suffix(".pdf") {
                    translations.insert(fp.to_string(), entity);
                }
                continue;
            }
            if let Some(rest) = entity.path.strip_prefix(".scientify/papers/") {
                if let Some(fp) = rest.strip_suffix(".json") {
                    records.insert(fp.to_string(), entity);
                }
                continue;
            }
            if entity.path.starts_with(".scientify/") {
                continue;
            }
            let lower = entity.path.to_ascii_lowercase();
            if lower.ends_with(".notes.md") {
                notes.insert(lower, entity);
            } else if lower.ends_with(".pdf") {
                pdfs.push(entity);
            }
        }

        let mut papers = Vec::with_capacity(pdfs.len());
        for pdf in pdfs {
            let fingerprint = pdf.hash.clone().unwrap_or_default();
            let (folder, filename) = split_folder_and_name(&pdf.path);
            let default_title = filename
                .strip_suffix(".pdf")
                .or_else(|| filename.strip_suffix(".PDF"))
                .unwrap_or(&filename)
                .to_string();

            let mut title = default_title;
            let mut authors = Vec::new();
            let mut year = None;
            let mut venue = None;
            let mut doi = None;
            let mut highlight_count = 0usize;

            let outbox_rec = self
                .get_outbox_by_key(
                    project_id,
                    "library",
                    &format!(".scientify/papers/{fingerprint}.json"),
                )
                .ok()
                .flatten();
            let rec_bytes = outbox_rec.map(|row| row.payload).or_else(|| {
                records
                    .get(&fingerprint)
                    .and_then(|rec_entity| rec_entity.hash.as_deref())
                    .and_then(|rec_sha| self.read_cached_blob(rec_sha).ok().flatten())
            });
            if let Some(bytes) = rec_bytes {
                if let Ok(json) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(t) = json["reference"]["title"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        title = t.to_string();
                    }
                    if let Some(arr) = json["reference"]["authors"].as_array() {
                        authors = arr
                            .iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect();
                    }
                    year = json["reference"]["year"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    venue = json["reference"]["venue"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    doi = json["reference"]["doi"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    highlight_count = json["annotations"].as_array().map(|a| a.len()).unwrap_or(0);
                }
            }

            let trans_entity = translations.get(&fingerprint).copied();
            let note_key = format!(
                "{}.notes.md",
                pdf.path[..pdf.path.len().saturating_sub(4)].to_ascii_lowercase()
            );
            let has_note = notes.contains_key(&note_key);

            let (cached_original, pinned_orig) = if fingerprint.len() == 64 {
                self.is_blob_cached(&fingerprint).unwrap_or((false, false))
            } else {
                (false, false)
            };
            let (cached_translation, pinned_trans) = trans_entity
                .and_then(|e| e.hash.as_deref())
                .filter(|h| h.len() == 64)
                .and_then(|h| self.is_blob_cached(h).ok())
                .unwrap_or((false, false));

            let key = format!("{project_id}:{}", pdf.path);
            let progress = progress_map.get(&key).cloned();

            papers.push(MobilePaper {
                project_id: project_id.to_string(),
                path: pdf.path.clone(),
                folder,
                filename,
                fingerprint,
                size_bytes: pdf.size.unwrap_or(0),
                title,
                authors,
                year,
                venue,
                doi,
                has_translation: trans_entity.is_some(),
                translation_size_bytes: trans_entity.and_then(|e| e.size),
                has_note,
                cached_original,
                cached_translation,
                pinned: pinned_orig || pinned_trans,
                highlight_count,
                updated_at: pdf.updated_at.clone(),
                progress,
            });
        }

        // Most recently read or updated papers first, then alphabetical.
        papers.sort_by(|a, b| {
            let a_recent = a.progress.as_ref().map(|p| p.updated_at).unwrap_or(0);
            let b_recent = b.progress.as_ref().map(|p| p.updated_at).unwrap_or(0);
            b_recent
                .cmp(&a_recent)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.path.cmp(&b.path))
        });
        Ok(papers)
    }

    pub fn list_docs(&self, project_id: &str) -> Result<Vec<MobileDocSummary>, String> {
        let entities = self.list_active_entities(project_id, "doc")?;
        let mut docs = Vec::with_capacity(entities.len());
        for entity in entities {
            let id = entity
                .path
                .strip_suffix(".json")
                .unwrap_or(&entity.path)
                .to_string();
            let mut title = id.clone();
            if let Some(sha) = entity.hash.as_deref() {
                if let Ok(Some(bytes)) = self.read_cached_blob(sha) {
                    if let Ok(json) = serde_json::from_slice::<Value>(&bytes) {
                        if let Some(t) = json["title"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            title = t.to_string();
                        }
                    }
                }
            }
            docs.push(MobileDocSummary {
                project_id: project_id.to_string(),
                path: entity.path,
                id,
                title,
                revision: entity.revision,
                size_bytes: entity.size.unwrap_or(0),
                updated_at: entity.updated_at,
            });
        }
        docs.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.title.cmp(&b.title))
        });
        Ok(docs)
    }

    /// Inserts or coalesces an offline/conflicted entity edit in the local Outbox.
    /// Keeps the original `base_revision` when updating an already queued edit for the same path.
    #[allow(clippy::too_many_arguments)]
    pub fn enqueue_outbox(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
        content_type: &str,
        base_revision: u64,
        payload: &[u8],
        status: &str,
        last_error: Option<&str>,
    ) -> Result<i64, String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "INSERT INTO outbox(
               project_id, domain, path, content_type, base_revision,
               payload, status, last_error, attempts, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9)
             ON CONFLICT(project_id, domain, path) DO UPDATE SET
               content_type = excluded.content_type,
               payload = excluded.payload,
               status = excluded.status,
               last_error = excluded.last_error,
               updated_at = excluded.updated_at",
            params![
                project_id,
                domain,
                path,
                content_type,
                base_revision as i64,
                payload,
                status,
                last_error,
                now
            ],
        )
        .map_err(db_err)?;
        conn.query_row(
            "SELECT id FROM outbox WHERE project_id = ?1 AND domain = ?2 AND path = ?3",
            params![project_id, domain, path],
            |row| row.get(0),
        )
        .map_err(db_err)
    }

    pub fn get_outbox_by_key(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
    ) -> Result<Option<OutboxRow>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.query_row(
            "SELECT id, project_id, domain, path, content_type, base_revision,
                    payload, status, last_error, attempts, created_at, updated_at
             FROM outbox
             WHERE project_id = ?1 AND domain = ?2 AND path = ?3",
            params![project_id, domain, path],
            row_to_outbox,
        )
        .optional()
        .map_err(db_err)
    }

    pub fn get_outbox(&self, id: i64) -> Result<Option<OutboxRow>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.query_row(
            "SELECT id, project_id, domain, path, content_type, base_revision,
                    payload, status, last_error, attempts, created_at, updated_at
             FROM outbox
             WHERE id = ?1",
            params![id],
            row_to_outbox,
        )
        .optional()
        .map_err(db_err)
    }

    pub fn list_outbox(&self) -> Result<Vec<OutboxRow>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, domain, path, content_type, base_revision,
                        payload, status, last_error, attempts, created_at, updated_at
                 FROM outbox
                 ORDER BY CASE status WHEN 'conflict' THEN 0 ELSE 1 END, updated_at DESC",
            )
            .map_err(db_err)?;
        let rows = stmt.query_map([], row_to_outbox).map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn mark_outbox_attempt(
        &self,
        id: i64,
        status: &str,
        last_error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "UPDATE outbox
             SET status = ?2, last_error = ?3, attempts = attempts + 1, updated_at = ?4
             WHERE id = ?1",
            params![id, status, last_error, now_ms()],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn delete_outbox(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute("DELETE FROM outbox WHERE id = ?1", params![id])
            .map_err(db_err)?;
        Ok(())
    }

    pub fn delete_outbox_by_key(
        &self,
        project_id: &str,
        domain: &str,
        path: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "DELETE FROM outbox WHERE project_id = ?1 AND domain = ?2 AND path = ?3",
            params![project_id, domain, path],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// Reads synced `experiment` and `run` record entities for a read-only mobile experiment board.
    pub fn list_experiments_and_runs(
        &self,
        project_id: &str,
    ) -> Result<MobileExperimentBoard, String> {
        let exp_entities = self.list_active_entities(project_id, "experiment")?;
        let run_entities = self.list_active_entities(project_id, "run")?;

        let mut runs = Vec::with_capacity(run_entities.len());
        let mut run_counts: HashMap<String, usize> = HashMap::new();

        for entity in run_entities {
            let Some(val) = entity.content else {
                continue;
            };
            let id = val["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(&entity.path)
                .to_string();
            let experiment_id = val["experimentId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref eid) = experiment_id {
                *run_counts.entry(eid.clone()).or_insert(0) += 1;
            }
            let name = val["name"]
                .as_str()
                .or_else(|| val["title"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id)
                .to_string();
            let status = val["status"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("completed")
                .to_string();
            let model = val["model"]
                .as_str()
                .or_else(|| val["configuration"]["executable"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let dataset = val["dataset"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let branch = val["branch"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let git_commit = val["gitCommit"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(10).collect());
            let exit_code = val["exitCode"].as_i64().map(|n| n as i32);
            let notes = val["notes"]
                .as_str()
                .or_else(|| val["summary"].as_str())
                .or_else(|| val["error"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(280).collect());
            let started_at = value_timestamp(&val["startedAt"]);
            let ended_at = value_timestamp(&val["endedAt"]);
            let updated_at = value_timestamp(&val["updatedAt"])
                .or_else(|| started_at.clone())
                .or(entity.updated_at);
            let metrics = extract_metrics(&val["metrics"]);

            runs.push(MobileRun {
                id,
                project_id: project_id.to_string(),
                experiment_id,
                name,
                status,
                model,
                dataset,
                branch,
                git_commit,
                exit_code,
                metrics,
                notes,
                started_at,
                ended_at,
                updated_at,
            });
        }

        runs.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.started_at.cmp(&a.started_at))
                .then_with(|| a.name.cmp(&b.name))
        });

        let mut experiments = Vec::with_capacity(exp_entities.len());
        for entity in exp_entities {
            let Some(val) = entity.content else {
                continue;
            };
            if val["archived"].as_bool() == Some(true) {
                continue;
            }
            let id = val["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(&entity.path)
                .to_string();
            let name = val["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id)
                .to_string();
            let purpose = val["purpose"]
                .as_str()
                .map(str::trim)
                .unwrap_or_default()
                .to_string();
            let updated_at = value_timestamp(&val["updatedAt"]).or(entity.updated_at);
            let run_count = run_counts.get(&id).copied().unwrap_or(0);
            experiments.push(MobileExperiment {
                id,
                project_id: project_id.to_string(),
                name,
                purpose,
                updated_at,
                run_count,
            });
        }
        experiments.sort_by(|a, b| {
            b.run_count
                .cmp(&a.run_count)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.name.cmp(&b.name))
        });

        Ok(MobileExperimentBoard {
            project_id: project_id.to_string(),
            experiments,
            runs,
        })
    }

    /// Reads synced project metadata (`name`, `question`, `field`) to derive default radar topics.
    pub fn project_research_meta(
        &self,
        project_id: &str,
    ) -> Result<(String, Option<String>, Option<String>), String> {
        let project_name = self
            .list_projects()?
            .into_iter()
            .find(|p| p.id == project_id)
            .map(|p| p.name)
            .unwrap_or_default();
        let meta = self
            .get_entity(project_id, "project", "meta")?
            .and_then(|e| e.content);
        let question = meta
            .as_ref()
            .and_then(|v| v["question"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let field = meta
            .as_ref()
            .and_then(|v| v["field"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        Ok((project_name, question, field))
    }

    pub fn get_radar_cache(&self, project_id: &str) -> Result<Option<RadarFeed>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT query, refreshed_at, payload FROM radar_cache WHERE project_id = ?1",
                params![project_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((query, refreshed_at, payload)) = row else {
            return Ok(None);
        };
        let items = serde_json::from_str(&payload).unwrap_or_default();
        Ok(Some(RadarFeed {
            project_id: project_id.to_string(),
            query,
            refreshed_at,
            items,
        }))
    }

    pub fn put_radar_cache(&self, feed: &RadarFeed) -> Result<(), String> {
        let payload = serde_json::to_string(&feed.items).map_err(db_err)?;
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "INSERT INTO radar_cache(project_id, query, refreshed_at, payload)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(project_id) DO UPDATE SET
               query = excluded.query,
               refreshed_at = excluded.refreshed_at,
               payload = excluded.payload",
            params![feed.project_id, feed.query, feed.refreshed_at, payload],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn set_radar_action(
        &self,
        project_id: &str,
        work_id: &str,
        action: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(db_err)?;
        conn.execute(
            "INSERT INTO radar_actions(project_id, work_id, action, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(project_id, work_id) DO UPDATE SET
               action = excluded.action,
               updated_at = excluded.updated_at",
            params![project_id, work_id, action, now_ms()],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn list_radar_actions(&self, project_id: &str) -> Result<HashMap<String, String>, String> {
        let conn = self.conn.lock().map_err(db_err)?;
        let mut stmt = conn
            .prepare("SELECT work_id, action FROM radar_actions WHERE project_id = ?1")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![project_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_err)?;
        let mut out = HashMap::new();
        for item in rows {
            let (k, v) = item.map_err(db_err)?;
            out.insert(k, v);
        }
        Ok(out)
    }
}

fn value_timestamp(value: &Value) -> Option<String> {
    if let Some(s) = value.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(s.to_string());
    }
    if let Some(ms) = value.as_i64() {
        return chrono::DateTime::from_timestamp_millis(ms).map(|dt| dt.to_rfc3339());
    }
    None
}

fn extract_metrics(value: &Value) -> Vec<MetricPoint> {
    let mut out = Vec::new();
    if let Some(arr) = value.as_array() {
        for item in arr.iter().take(12) {
            let Some(name) = item["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let formatted = format_metric_value(&item["value"]);
            if !formatted.is_empty() {
                out.push(MetricPoint {
                    name: name.to_string(),
                    value: formatted,
                });
            }
        }
    } else if let Some(obj) = value.as_object() {
        for (name, val) in obj.iter().take(12) {
            let formatted = format_metric_value(val);
            if !formatted.is_empty() {
                out.push(MetricPoint {
                    name: name.clone(),
                    value: formatted,
                });
            }
        }
    }
    out
}

fn format_metric_value(val: &Value) -> String {
    if let Some(n) = val.as_f64() {
        if (n.fract()).abs() < 1e-6 {
            format!("{n:.0}")
        } else {
            format!("{n:.4}")
                .trim_end_matches('0')
                .trim_end_matches('.')
                .to_string()
        }
    } else if let Some(s) = val.as_str() {
        s.trim().chars().take(40).collect()
    } else if let Some(b) = val.as_bool() {
        b.to_string()
    } else {
        String::new()
    }
}

fn row_to_outbox(row: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxRow> {
    Ok(OutboxRow {
        id: row.get(0)?,
        project_id: row.get(1)?,
        domain: row.get(2)?,
        path: row.get(3)?,
        content_type: row.get(4)?,
        base_revision: row.get::<_, i64>(5)?.max(0) as u64,
        payload: row.get(6)?,
        status: row.get(7)?,
        last_error: row.get(8)?,
        attempts: row.get::<_, i64>(9)?.max(0) as u32,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn row_to_entity(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncEntity> {
    let raw_content: Option<String> = row.get(8)?;
    let content = raw_content.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    Ok(SyncEntity {
        domain: row.get(0)?,
        path: row.get(1)?,
        revision: row.get::<_, i64>(2)?.max(0) as u64,
        change_seq: row.get::<_, i64>(3)?.max(0) as u64,
        deleted: row.get::<_, i64>(4)? != 0,
        hash: row.get(5)?,
        size: row.get::<_, Option<i64>>(6)?.map(|v| v.max(0) as u64),
        blob_id: row.get(7)?,
        content,
        updated_at: row.get(9)?,
    })
}

fn split_folder_and_name(path: &str) -> (String, String) {
    match path.rsplit_once('/') {
        Some((folder, name)) => (folder.to_string(), name.to_string()),
        None => (String::new(), path.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn joins_papers_with_translations_records_notes_and_progress() {
        let dir = tempfile::tempdir().unwrap();
        let store = SyncStore::open(dir.path()).unwrap();
        store
            .upsert_projects(&[CloudProject {
                id: "p1".into(),
                name: "Diffusion".into(),
                role: "owner".into(),
                owner_id: Some("u1".into()),
                color: None,
                description: None,
                change_seq: 10,
                cursor: 0,
                updated_at: Some("2026-12-04T00:00:00Z".into()),
                synced_at: None,
            }])
            .unwrap();

        let pdf_fp = "a".repeat(64);
        let rec_fp = "b".repeat(64);
        let trans_fp = "c".repeat(64);
        let note_fp = "d".repeat(64);

        let record_bytes = serde_json::to_vec(&json!({
            "version": 1,
            "reference": {
                "title": "Attention Is All You Need",
                "authors": ["Vaswani, Ashish"],
                "year": "2017",
                "venue": "NeurIPS"
            },
            "annotations": [{ "id": "h1", "kind": "highlight", "page": 0 }]
        }))
        .unwrap();
        store
            .put_cached_blob(&rec_fp, &record_bytes, false)
            .unwrap();

        store
            .apply_entities(
                "p1",
                &[
                    SyncEntity {
                        domain: "library".into(),
                        path: "Core/attention.pdf".into(),
                        revision: 1,
                        change_seq: 1,
                        deleted: false,
                        hash: Some(pdf_fp.clone()),
                        size: Some(1_200_000),
                        blob_id: Some("b-pdf".into()),
                        content: None,
                        updated_at: Some("2026-12-04T01:00:00Z".into()),
                    },
                    SyncEntity {
                        domain: "library".into(),
                        path: format!(".scientify/papers/{pdf_fp}.json"),
                        revision: 1,
                        change_seq: 2,
                        deleted: false,
                        hash: Some(rec_fp),
                        size: Some(record_bytes.len() as u64),
                        blob_id: Some("b-rec".into()),
                        content: None,
                        updated_at: Some("2026-12-04T01:01:00Z".into()),
                    },
                    SyncEntity {
                        domain: "library".into(),
                        path: format!(".scientify/translations/{pdf_fp}.pdf"),
                        revision: 1,
                        change_seq: 3,
                        deleted: false,
                        hash: Some(trans_fp),
                        size: Some(1_500_000),
                        blob_id: Some("b-tr".into()),
                        content: None,
                        updated_at: Some("2026-12-04T01:02:00Z".into()),
                    },
                    SyncEntity {
                        domain: "library".into(),
                        path: "Core/attention.notes.md".into(),
                        revision: 1,
                        change_seq: 4,
                        deleted: false,
                        hash: Some(note_fp),
                        size: Some(42),
                        blob_id: Some("b-note".into()),
                        content: None,
                        updated_at: Some("2026-12-04T01:03:00Z".into()),
                    },
                ],
                4,
                "2026-12-04T02:00:00Z",
            )
            .unwrap();

        store
            .save_reading_progress("p1:Core/attention.pdf", 4, 0.35, "translation")
            .unwrap();

        let papers = store.list_papers("p1").unwrap();
        assert_eq!(papers.len(), 1);
        let p = &papers[0];
        assert_eq!(p.folder, "Core");
        assert_eq!(p.title, "Attention Is All You Need");
        assert_eq!(p.year.as_deref(), Some("2017"));
        assert!(p.has_translation);
        assert!(p.has_note);
        assert_eq!(p.highlight_count, 1);
        assert_eq!(p.progress.as_ref().unwrap().page, 4);
        assert_eq!(p.progress.as_ref().unwrap().mode, "translation");
    }

    #[test]
    fn clear_cache_respects_pinned_items() {
        let dir = tempfile::tempdir().unwrap();
        let store = SyncStore::open(dir.path()).unwrap();
        let pinned = "1".repeat(64);
        let temp = "2".repeat(64);
        store
            .put_cached_blob(&pinned, b"pinned-data", true)
            .unwrap();
        store
            .put_cached_blob(&temp, b"temp-data-1234", false)
            .unwrap();

        let after = store.clear_cache(true).unwrap();
        assert_eq!(after.item_count, 1);
        assert_eq!(after.pinned_bytes, 11);
        assert!(store.read_cached_blob(&pinned).unwrap().is_some());
        assert!(store.read_cached_blob(&temp).unwrap().is_none());
    }

    #[test]
    fn outbox_coalesces_repeated_offline_edits_and_preserves_base_revision() {
        let dir = tempfile::tempdir().unwrap();
        let store = SyncStore::open(dir.path()).unwrap();
        let id1 = store
            .enqueue_outbox(
                "p1",
                "library",
                "paper.notes.md",
                "text/markdown",
                3,
                b"draft v1",
                "pending",
                Some("offline"),
            )
            .unwrap();
        let id2 = store
            .enqueue_outbox(
                "p1",
                "library",
                "paper.notes.md",
                "text/markdown",
                3,
                b"draft v2",
                "conflict",
                Some("conflict rev 4"),
            )
            .unwrap();
        assert_eq!(id1, id2);
        let items = store.list_outbox().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].base_revision, 3);
        assert_eq!(items[0].payload, b"draft v2");
        assert_eq!(items[0].status, "conflict");
        store.delete_outbox(id1).unwrap();
        assert!(store.list_outbox().unwrap().is_empty());
    }

    #[test]
    fn reads_synced_experiments_and_runs_with_array_and_map_metrics() {
        let dir = tempfile::tempdir().unwrap();
        let store = SyncStore::open(dir.path()).unwrap();
        store
            .apply_entities(
                "p1",
                &[
                    SyncEntity {
                        domain: "experiment".into(),
                        path: "exp1".into(),
                        revision: 1,
                        change_seq: 1,
                        deleted: false,
                        hash: None,
                        size: None,
                        blob_id: None,
                        content: Some(json!({
                            "id": "exp1",
                            "name": "主干消融",
                            "purpose": "验证注意力稀疏化提速效果",
                            "updatedAt": "2026-12-06T08:00:00Z"
                        })),
                        updated_at: Some("2026-12-06T08:00:00Z".into()),
                    },
                    SyncEntity {
                        domain: "run".into(),
                        path: "run1".into(),
                        revision: 1,
                        change_seq: 2,
                        deleted: false,
                        hash: None,
                        size: None,
                        blob_id: None,
                        content: Some(json!({
                            "id": "run1",
                            "experimentId": "exp1",
                            "name": "epoch-30-baseline",
                            "status": "completed",
                            "model": "Qwen2.5-VL-7B",
                            "dataset": "MementoBench",
                            "branch": "main",
                            "gitCommit": "6cbe8e6123456789",
                            "exitCode": 0,
                            "metrics": [
                                { "name": "accuracy", "value": 0.874 },
                                { "name": "latency_ms", "value": 42.0 }
                            ],
                            "updatedAt": "2026-12-06T09:30:00Z"
                        })),
                        updated_at: Some("2026-12-06T09:30:00Z".into()),
                    },
                ],
                2,
                "2026-12-06T10:00:00Z",
            )
            .unwrap();

        let board = store.list_experiments_and_runs("p1").unwrap();
        assert_eq!(board.experiments.len(), 1);
        assert_eq!(board.experiments[0].run_count, 1);
        assert_eq!(board.runs.len(), 1);
        assert_eq!(board.runs[0].metrics.len(), 2);
        assert_eq!(board.runs[0].metrics[0].name, "accuracy");
        assert_eq!(board.runs[0].metrics[0].value, "0.874");
        assert_eq!(board.runs[0].metrics[1].value, "42");
    }
}
