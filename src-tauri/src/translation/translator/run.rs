//! Running the bundled engine on one paper and reading what it reports.

use super::*;

/// Translates `job.source` into `job.target` with the bundled engine, reporting 0–100 and stage.
pub(super) fn run_engine(
    python: &Path,
    assets: &Path,
    base: &Path,
    job: &Job,
    model: &Model,
    stop: &AtomicBool,
    progress: impl Fn(f64, Option<String>),
) -> Result<(), String> {
    let work = base.join("work").join(&job.fingerprint);
    let _ = std::fs::remove_dir_all(&work);
    for folder in [&work, &base.join("home"), &base.join("tmp")] {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    }
    let runner = base.join("run.py");
    std::fs::write(&runner, RUNNER).map_err(|e| e.to_string())?;
    let source = work.join("paper.pdf");
    std::fs::copy(&job.source, &source).map_err(|e| format!("无法读取论文：{e}"))?;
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
    let args: Vec<String> = [
        path(&runner),
        path(&source),
        "--openaicompatible".into(),
        "--openai-compatible-model".into(),
        model.model.clone(),
        "--openai-compatible-base-url".into(),
        base_url(model)?,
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
        "10".into(),
        "--pool-max-workers".into(),
        "8".into(),
        "--custom-system-prompt".into(),
        PROMPT.into(),
    ]
    .into();
    // The installation stays untouched: settings, caches and compiled modules live here.
    let home = path(&base.join("home"));
    let tmp = path(&base.join("tmp"));
    let pycache = path(&base.join("pycache"));
    let assets = path(assets);
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    for (name, value) in [
        ("HOME", home.as_str()),
        ("USERPROFILE", home.as_str()),
        ("TEMP", tmp.as_str()),
        ("TMP", tmp.as_str()),
        ("TMPDIR", tmp.as_str()),
        ("PYTHONPYCACHEPREFIX", pycache.as_str()),
        ("CAPSIO_BABELDOC_ASSETS", assets.as_str()),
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
    for name in ["VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP"] {
        env.remove(name);
    }
    // The proxy set in Settings → Network; following the system, Python reads it itself.
    env.extend(crate::platform::network::environment(false));
    let log = work.join("run.log");
    let last = Mutex::new((-1.0f64, Option::<String>::None));
    let code =
        crate::platform::local_process::run_logged(python, &args, &work, &env, &log, stop, || {
            if let (Some((value, stage)), _) = read_events(&log) {
                let mut seen = last.lock().unwrap_or_else(|e| e.into_inner());
                if (value - seen.0).abs() >= 1.0 || stage != seen.1 {
                    *seen = (value, stage.clone());
                    progress(value, stage);
                }
            }
        })?;
    if stop.load(Ordering::SeqCst) {
        return Err("已停止。".into());
    }
    match read_events(&log).1 {
        Some(Ok(done)) if code == 0 => {
            let produced = PathBuf::from(done);
            if let Some(folder) = job.target.parent() {
                std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
            }
            // Never leave a half-written translation where sync and the reader look.
            let partial = job.target.with_extension("partial");
            std::fs::copy(&produced, &partial)
                .and_then(|_| std::fs::rename(&partial, &job.target))
                .map_err(|e| format!("无法保存译文：{e}"))?;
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
        Some(Err(message)) => Err(message),
        _ => {
            let text =
                String::from_utf8_lossy(&std::fs::read(&log).unwrap_or_default()).into_owned();
            Err(text
                .lines()
                .rfind(|l| !l.trim().is_empty())
                .unwrap_or("翻译引擎意外退出。")
                .to_string())
        }
    }
}

/// Compact token/batch/cache metrics summary from the runner's `done` event.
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
        "batches",
        "prompt",
        "cache_hit_prompt",
        "completion",
        "cache_hits",
        "dedup_hits",
        "skipped",
        "fallbacks",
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
pub(super) type RunEvents = (Option<ProgressEvent>, Option<Result<String, String>>);

/// The JSON lines the runner printed so far: the last progress (value + stage), and the end.
pub(super) fn read_events(log: &Path) -> RunEvents {
    let text = std::fs::read(log).unwrap_or_default();
    let text = String::from_utf8_lossy(&text);
    let mut progress = None;
    let mut end = None;
    for line in text.lines() {
        let line = line.trim();
        if !line.starts_with("{\"type\"") {
            continue;
        }
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match event["type"].as_str() {
            Some("progress") => {
                if let Some(value) = event["value"].as_f64() {
                    let stage = event["stage"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    progress = Some((value, stage));
                }
            }
            Some("done") => end = Some(Ok(event["path"].as_str().unwrap_or("").to_string())),
            Some("error") => {
                end = Some(Err(event["message"]
                    .as_str()
                    .unwrap_or("翻译失败。")
                    .to_string()))
            }
            _ => {}
        }
    }
    (progress, end)
}
