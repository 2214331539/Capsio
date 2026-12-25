//! Local SQLite persistence for mobile metadata indexing, auth state, reading progress,
//! and LRU on-demand blob cache management.

mod cache;
mod outbox;
mod research;
#[cfg(test)]
mod tests;

use crate::types::{AuthTokens, CloudProject, SyncEntity, DEFAULT_ENDPOINT};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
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
    pub(super) root: PathBuf,
    pub(super) blobs_dir: PathBuf,
    pub(super) conn: Mutex<Connection>,
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(super) fn db_err(error: impl std::fmt::Display) -> String {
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
