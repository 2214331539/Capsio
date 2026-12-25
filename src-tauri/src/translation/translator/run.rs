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

/// Resolves the target translation language from workspace settings (defaulting to `zh-CN`).
pub(super) fn resolve_target_lang(data: &serde_json::Value) -> String {
    let raw = data["settings"]["translationTargetLang"]
        .as_str()
        .or_else(|| data["settings"]["translation"]["targetLanguage"].as_str())
        .unwrap_or("zh-CN")
        .trim();
    match raw {
        "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "fr" | "de" | "es" => raw.to_string(),
        _ => "zh-CN".to_string(),
    }
}

/// Resolves effective background auto-translation mode (`open` | `new` | `all`).
/// When the user has not explicitly chosen a mode and targets English (or English UI),
/// defaults to `open` so English papers are never auto-translated behind the user's back.
pub(super) fn resolve_auto_mode<'a>(data: &'a serde_json::Value, target_lang: &str) -> &'a str {
    if let Some(explicit) = data["settings"]["translationAutoMode"].as_str() {
        return explicit;
    }
    let ui_lang = data["settings"]["uiLanguage"].as_str().unwrap_or("");
    if target_lang.eq_ignore_ascii_case("en") || ui_lang.eq_ignore_ascii_case("en") {
        "open"
    } else {
        "new"
    }
}

/// Language-specific academic system prompt. Keeps the battle-tested `PROMPT` verbatim for `zh-CN`.
pub(super) fn prompt_for_language(lang_out: &str) -> String {
    match lang_out {
        "zh-CN" => PROMPT.to_string(),
        "zh-TW" => "學術文獻英譯繁體中文專家：譯文準確流暢。\
保留作者/機構/期刊/圖表號/文獻引用(如Smith et al.,2015)、基因蛋白縮寫、拉丁學名、單位及全部公式佔位符標籤不變；術語統一；僅輸出譯文。"
            .to_string(),
        other => format!(
            "Academic paper translator into {other}: produce accurate, natural scholarly prose. \
Keep authors, affiliations, venues, figure/table numbers, citations (e.g. Smith et al., 2015), \
gene/protein abbreviations, Latin names, units, and all formula placeholder tags verbatim; keep terminology consistent; output ONLY the translation."
        ),
    }
}

/// Computes per-subprocess concurrency cap so parallel papers stay within gateway limits.
pub(super) fn concurrency_budget(official: bool, concurrent_jobs: usize) -> usize {
    let slots = concurrent_jobs.max(1);
    let total = if official { 8 } else { 16 };
    (total / slots).max(2)
}

/// Translates `job.source` into `job.target` with the bundled engine, reporting 0–100 and stage.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_engine(
    python: &Path,
    assets: &Path,
    base: &Path,
    job: &Job,
    model: &Model,
    concurrent_jobs: usize,
    stop: &AtomicBool,
    progress: impl Fn(f64, Option<String>),
) -> Result<(), RunError> {
    let work = base.join("work").join(&job.fingerprint);
    let _ = std::fs::remove_dir_all(&work);
    for folder in [&work, &base.join("home"), &base.join("tmp")] {
        std::fs::create_dir_all(folder).map_err(|e| RunError::plain(e.to_string()))?;
    }
    for (filename, content) in [
        ("thinking_rules.json", crate::ai::THINKING_RULES_JSON),
        ("translator_thinking.py", RUNNER_THINKING),
        ("translator_filters.py", RUNNER_FILTERS),
        ("translator_batching.py", RUNNER_BATCHING),
        ("translator_core.py", RUNNER_CORE),
        ("translator_layout.py", RUNNER_LAYOUT),
        ("translator_pipeline.py", RUNNER_PIPELINE),
    ] {
        write_script_if_changed(&base.join(filename), content).map_err(RunError::plain)?;
    }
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
    // Official gateway caps total concurrency at 8 (600 RPM); BYOK scales up via AIMD (8..16).
    // When 2 papers run in parallel, split the concurrency cap cleanly between them.
    let budget = concurrency_budget(model.official, concurrent_jobs);
    let qps = if model.official {
        if concurrent_jobs > 1 {
            "10"
        } else {
            "20"
        }
    } else if concurrent_jobs > 1 {
        "16"
    } else {
        "30"
    };
    let workers = budget.to_string();
    let target_lang = if job.target_lang.trim().is_empty() {
        "zh-CN"
    } else {
        job.target_lang.as_str()
    };
    let source_lang = if target_lang.eq_ignore_ascii_case("en") {
        "zh"
    } else {
        "en"
    };
    let prompt = prompt_for_language(target_lang);
    let mut args: Vec<String> = vec![
        path(&runner),
        path(&source),
        "--openaicompatible".into(),
        "--openai-compatible-model".into(),
        model.model.clone(),
        "--openai-compatible-base-url".into(),
        base_url(model).map_err(RunError::plain)?,
        "--lang-in".into(),
        source_lang.into(),
        "--lang-out".into(),
        target_lang.into(),
        "--output".into(),
        path(&work),
        "--watermark-output-mode".into(),
        "no_watermark".into(),
        "--no-dual".into(),
        "--no-auto-extract-glossary".into(),
        "--qps".into(),
        qps.into(),
        "--pool-max-workers".into(),
        workers.clone(),
        "--custom-system-prompt".into(),
        prompt,
    ];
    if job.ignore_cache {
        args.push("--ignore-cache".into());
    }
    // The installation stays untouched: settings, caches and compiled modules live here.
    let home = path(&base.join("home"));
    let base_dir = path(base);
    let tmp = path(&base.join("tmp"));
    let pycache = path(&base.join("pycache"));
    let assets = path(assets);
    let official_flag = if model.official { "1" } else { "0" };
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
        ("CAPSIO_TRANSLATE_CONCURRENCY", workers.as_str()),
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
    let code =
        crate::platform::local_process::run_logged(python, &args, &work, &env, &log, stop, || {
            let latest_progress = {
                let mut state = reader.lock().unwrap_or_else(|e| e.into_inner());
                state.poll(&log);
                state.progress.clone()
            };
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
