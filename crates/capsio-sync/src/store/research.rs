//! Experiment/run board queries and research radar cache persistence.

use super::{db_err, now_ms, SyncStore};
use crate::types::{MetricPoint, MobileExperiment, MobileExperimentBoard, MobileRun, RadarFeed};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::collections::HashMap;

impl SyncStore {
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
