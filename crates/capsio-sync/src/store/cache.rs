//! On-demand LRU blob cache, reading progress, and joined paper/document catalog queries.

use super::{db_err, now_ms, SyncStore};
use crate::types::{CacheStats, MobileDocSummary, MobilePaper, ReadingProgress, SyncEntity};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use uuid::Uuid;

impl SyncStore {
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
}

fn split_folder_and_name(path: &str) -> (String, String) {
    match path.rsplit_once('/') {
        Some((folder, name)) => (folder.to_string(), name.to_string()),
        None => (String::new(), path.to_string()),
    }
}
