//! Running the bundled engine on one paper and reading what it reports.

use super::*;
use std::io::{Read, Seek, SeekFrom};

/// Structured error returned by the runner (with explicit `model` vs `paper` classification).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RunError {
    pub(super) message: String,
    pub(super) kind: Option<String>,
}

impl RunError {
    pub(super) fn plain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: None,
        }
    }

    pub(super) fn classified(message: impl Into<String>, kind: Option<String>) -> Self {
        Self {
            message: message.into(),
            kind,
        }
    }
}

fn write_script_if_changed(path: &Path, content: &str) -> Result<(), String> {
    if std::fs::read_to_string(path).is_ok_and(|existing| existing == content) {
        return Ok(());
    }
    let tmp = path.with_extension("py.tmp");
    std::fs::write(&tmp, content)
        .and_then(|()| std::fs::rename(&tmp, path))
        .or_else(|_| std::fs::write(path, content))
        .map_err(|e| e.to_string())
}

/// Translates `job.source` into `job.target` with the bundled engine, reporting 0–100, stage,
/// and optional fast first-pages preview events.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_engine(
    python: &Path,
    assets: &Path,
    base: &Path,
    job: &Job,
    model: &Model,
    stop: &AtomicBool,
    preview_pages: u32,
    progress: impl Fn(f64, Option<String>),
    on_preview: impl Fn(u32, u32),
) -> Result<(), RunError> {
    let work = base.join("work").join(&job.fingerprint);
    let _ = std::fs::remove_dir_all(&work);
    for folder in [&work, &base.join("home"), &base.join("tmp")] {
        std::fs::create_dir_all(folder).map_err(|e| RunError::plain(e.to_string()))?;
    }
    write_script_if_changed(&base.join("translator_core.py"), RUNNER_CORE)
        .map_err(RunError::plain)?;
    let runner = base.join("run.py");
    write_script_if_changed(&runner, RUNNER).map_err(RunError::plain)?;
    let source = work.join("paper.pdf");
    std::fs::copy(&job.source, &source)
        .map_err(|e| RunError::plain(format!("无法读取论文：{e}")))?;
    let key = if model.api_key.is_empty() {
        "none".to_string()
    } else {
        model.api_key.clone()
    };
    let path = |p: &Path| {
        crate::platform::local_process::process_path(p)
            .display()
            .to_string()
    };
    // Official gateway caps concurrency at 8 (600 RPM); BYOK scales up via AIMD (8..16).
    let (qps, workers) = if model.official {
        ("20", "8")
    } else {
        ("30", "16")
    };
    let args: Vec<String> = [
        path(&runner),
        path(&source),
        "--openaicompatible".into(),
        "--openai-compatible-model".into(),
        model.model.clone(),
        "--openai-compatible-base-url".into(),
        base_url(model).map_err(RunError::plain)?,
        "--lang-in".into(),
        "en".into(),
        "--lang-out".into(),
        "zh-CN".into(),
        "--output".into(),
        path(&work),
        "--watermark-output-mode".into(),
        "no_watermark".into(),
        "--no-dual".into(),
        "--no-auto-extract-glossary".into(),
        "--qps".into(),
        qps.into(),
        "--pool-max-workers".into(),
        workers.into(),
        "--custom-system-prompt".into(),
        PROMPT.into(),
    ]
    .into();
    // The installation stays untouched: settings, caches and compiled modules live here.
    let home = path(&base.join("home"));
    let base_dir = path(base);
    let tmp = path(&base.join("tmp"));
    let pycache = path(&base.join("pycache"));
    let assets = path(assets);
    let official_flag = if model.official { "1" } else { "0" };
    let preview_flag = preview_pages.to_string();
    let translation_data = base
        .parent()
        .map(|parent| parent.join("translation"))
        .filter(|dir| dir.is_dir())
        .map(|dir| path(&dir));
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    for (name, value) in [
        ("HOME", home.as_str()),
        ("USERPROFILE", home.as_str()),
        ("TEMP", tmp.as_str()),
        ("TMP", tmp.as_str()),
        ("TMPDIR", tmp.as_str()),
        ("PYTHONPYCACHEPREFIX", pycache.as_str()),
        ("CAPSIO_BABELDOC_ASSETS", assets.as_str()),
        ("CAPSIO_TRANSLATOR_BASE", base_dir.as_str()),
        ("CAPSIO_TRANSLATE_OFFICIAL", official_flag),
        ("CAPSIO_PREVIEW_PAGES", preview_flag.as_str()),
        ("PDF2ZH_OPENAI_COMPATIBLE_API_KEY", key.as_str()),
        ("PYTHONNOUSERSITE", "1"),
        ("PYTHONUTF8", "1"),
        ("PYTHONIOENCODING", "utf-8"),
        ("PYTHONUNBUFFERED", "1"),
        ("NO_COLOR", "1"),
        ("COLUMNS", "120"),
        ("HF_ENDPOINT", "https://hf-mirror.com"),
    ] {
        env.insert(name.into(), value.into());
    }
    if let Some(dir) = translation_data {
        env.insert("CAPSIO_TRANSLATION_DATA".into(), dir);
    }
    for name in ["VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP"] {
        env.remove(name);
    }
    // The proxy set in Settings → Network; following the system, Python reads it itself.
    env.extend(crate::platform::network::environment(false));
    let log = work.join("run.log");
    let reader = Mutex::new(EventReader::default());
    let last = Mutex::new((-1.0f64, Option::<String>::None));
    let preview_sent = Mutex::new(false);
    let code =
        crate::platform::local_process::run_logged(python, &args, &work, &env, &log, stop, || {
            let (latest_progress, pending_preview) = {
                let mut state = reader.lock().unwrap_or_else(|e| e.into_inner());
                state.poll(&log);
                (state.progress.clone(), state.preview.take())
            };
            if let Some(preview) = pending_preview {
                let mut sent = preview_sent.lock().unwrap_or_else(|e| e.into_inner());
                if !*sent {
                    let src = PathBuf::from(&preview.path);
                    let dst = preview_path(base, &job.fingerprint);
                    if src.is_file() && copy_atomic(&src, &dst).is_ok() {
                        *sent = true;
                        on_preview(preview.pages, preview.total_pages);
                    }
                }
            }
            if let Some((value, stage)) = latest_progress {
                let mut seen = last.lock().unwrap_or_else(|e| e.into_inner());
                if (value - seen.0).abs() >= 1.0 || stage != seen.1 {
                    *seen = (value, stage.clone());
                    progress(value, stage);
                }
            }
        })
        .map_err(RunError::plain)?;
    if stop.load(Ordering::SeqCst) {
        return Err(RunError::plain("已停止。"));
    }
    let end = {
        let mut state = reader.lock().unwrap_or_else(|e| e.into_inner());
        state.finish(&log);
        state.end.clone()
    };
    match end {
        Some(Ok(done)) if code == 0 => {
            let produced = PathBuf::from(done);
            if let Some(folder) = job.target.parent() {
                std::fs::create_dir_all(folder).map_err(|e| RunError::plain(e.to_string()))?;
            }
            // Never leave a half-written translation where sync and the reader look.
            let partial = job.target.with_extension("partial");
            std::fs::copy(&produced, &partial)
                .and_then(|_| std::fs::rename(&partial, &job.target))
                .map_err(|e| RunError::plain(format!("无法保存译文：{e}")))?;
            if let Some(summary) = done_metrics(&log) {
                self::log(base, &format!("{}: metrics {summary}", job.fingerprint));
            }
            let left = untranslated(&log);
            if left > 0 {
                self::log(
                    base,
                    &format!(
                        "{}: {left} paragraphs still in the original after every pass",
                        job.fingerprint
                    ),
                );
            }
            let _ = std::fs::remove_file(preview_path(base, &job.fingerprint));
            let _ = std::fs::remove_dir_all(&work);
            Ok(())
        }
        Some(Err(err)) => Err(err),
        _ => {
            let text =
                String::from_utf8_lossy(&std::fs::read(&log).unwrap_or_default()).into_owned();
            Err(RunError::plain(
                text.lines()
                    .rfind(|l| !l.trim().is_empty())
                    .unwrap_or("翻译引擎意外退出。"),
            ))
        }
    }
}

/// Compact token/stage/batch/cache metrics summary from the runner's `done` event.
pub(super) fn done_metrics(log: &Path) -> Option<String> {
    let metrics = String::from_utf8_lossy(&std::fs::read(log).unwrap_or_default())
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .filter(|event| event["type"] == "done")
        .filter_map(|event| event.get("metrics").cloned())
        .next_back()?;
    let obj = metrics.as_object()?;
    let mut parts = Vec::new();
    for key in [
        "elapsed_s",
        "preview_s",
        "startup_s",
        "layout_s",
        "translate_s",
        "typeset_s",
        "ref_pages_skipped",
        "requests",
        "rate_limited",
        "batches",
        "prompt",
        "cache_hit_prompt",
        "completion",
        "cache_hits",
        "dedup_hits",
        "skipped",
        "fallbacks",
        "salvaged",
        "split_retries",
        "in_pass_retries",
        "skipped_document",
        "optimized",
        "layout_optimized",
        "layout_provider",
        "babeldoc_version",
    ] {
        if let Some(val) = obj.get(key) {
            parts.push(format!("{key}={val}"));
        }
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// Paragraphs the finished run had to leave in the original.
pub(super) fn untranslated(log: &Path) -> u64 {
    String::from_utf8_lossy(&std::fs::read(log).unwrap_or_default())
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .filter(|event| event["type"] == "done")
        .filter_map(|event| event["untranslated"].as_u64())
        .next_back()
        .unwrap_or(0)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PreviewEvent {
    pub(super) path: String,
    pub(super) pages: u32,
    pub(super) total_pages: u32,
}

pub(super) type ProgressEvent = (f64, Option<String>);
#[cfg(test)]
pub(super) type RunEvents = (Option<ProgressEvent>, Option<Result<String, RunError>>);

/// Incremental O(N) reader for the runner's JSON-lines log: seeks to the previous byte offset
/// on each poll instead of re-reading and re-parsing the entire file every 80ms.
#[derive(Default)]
pub(super) struct EventReader {
    offset: u64,
    carry: String,
    pub(super) progress: Option<ProgressEvent>,
    pub(super) preview: Option<PreviewEvent>,
    pub(super) end: Option<Result<String, RunError>>,
}

impl EventReader {
    pub(super) fn poll(&mut self, log: &Path) {
        self.read_new(log, false);
    }

    pub(super) fn finish(&mut self, log: &Path) {
        self.read_new(log, true);
    }

    fn read_new(&mut self, log: &Path, flush_tail: bool) {
        let Ok(mut file) = std::fs::File::open(log) else {
            return;
        };
        let Ok(meta) = file.metadata() else {
            return;
        };
        if meta.len() < self.offset {
            // File was truncated/rewritten (e.g. in tests): reset cleanly.
            self.offset = 0;
            self.carry.clear();
        }
        if meta.len() > self.offset {
            if file.seek(SeekFrom::Start(self.offset)).is_err() {
                return;
            }
            let mut chunk = Vec::new();
            if file.read_to_end(&mut chunk).is_err() {
                return;
            }
            self.offset += chunk.len() as u64;
            self.carry.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(newline) = self.carry.find('\n') {
                let line = self.carry[..newline].to_string();
                self.carry.drain(..=newline);
                self.parse_line(&line);
            }
        }
        if flush_tail && !self.carry.trim().is_empty() {
            let tail = std::mem::take(&mut self.carry);
            self.parse_line(&tail);
        }
    }

    fn parse_line(&mut self, raw: &str) {
        let line = raw.trim();
        if !line.starts_with("{\"type\"") {
            return;
        }
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            return;
        };
        match event["type"].as_str() {
            Some("progress") => {
                if let Some(value) = event["value"].as_f64() {
                    let stage = event["stage"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    self.progress = Some((value, stage));
                }
            }
            Some("preview") => {
                if let Some(path) = event["path"].as_str().filter(|p| !p.is_empty()) {
                    let pages = event["pages"].as_u64().unwrap_or(3) as u32;
                    let total_pages = event["total_pages"].as_u64().unwrap_or(pages as u64) as u32;
                    self.preview = Some(PreviewEvent {
                        path: path.to_string(),
                        pages,
                        total_pages,
                    });
                }
            }
            Some("done") => {
                self.end = Some(Ok(event["path"].as_str().unwrap_or("").to_string()));
            }
            Some("error") => {
                let message = event["message"]
                    .as_str()
                    .unwrap_or("翻译失败。")
                    .to_string();
                let kind = event["kind"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                self.end = Some(Err(RunError::classified(message, kind)));
            }
            _ => {}
        }
    }
}

/// Convenience one-shot wrapper used by tests.
#[cfg(test)]
pub(super) fn read_events(log: &Path) -> RunEvents {
    let mut reader = EventReader::default();
    reader.finish(log);
    (reader.progress, reader.end)
}
