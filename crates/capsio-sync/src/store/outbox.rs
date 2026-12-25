//! Offline edit Outbox persistence and coalescing.

use super::{db_err, now_ms, OutboxRow, SyncStore};
use rusqlite::{params, OptionalExtension};

impl SyncStore {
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
