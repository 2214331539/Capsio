//! Full-text translation with BabelDOC (through pdf2zh-next): the translated PDF keeps
//! the original's layout, formulas and figures. The engine ships in the installer
//! (`release-resources/babeldoc`, built by `scripts/prepare-babeldoc.mjs`) and runs from
//! there; nothing is installed at run time.
//!
//! Translation happens in the background and never asks. Every PDF in a literature
//! folder is translated once: a paper someone opens in translation first, then papers
//! that arrived, then the ones already there. Papers go one at a time; when the model
//! is out of quota or unreachable the work pauses and resumes later. The result is
//! `.scientify/translations/<fingerprint>.pdf`, which syncs, so the devices of one
//! account share it: each device lists the papers it is about to translate in its own
//! small claim file beside the translations, and the others leave those alone.
use crate::ai::TextModel as Model;
use crate::ipc::trusted;
use crate::literature::library::LibraryState;
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
mod pause;
use pause::*;
mod claims;
use claims::*;
mod run;
use run::*;
mod commands;
pub use commands::*;
mod worker;
pub use worker::start;

const RUNNER: &str = include_str!("translator_run.py");
const RUNNER_CORE: &str = include_str!("translator_core.py");
const RUNNER_THINKING: &str = include_str!("translator_thinking.py");
const RUNNER_FILTERS: &str = include_str!("translator_filters.py");
const RUNNER_BATCHING: &str = include_str!("translator_batching.py");
const RUNNER_LAYOUT: &str = include_str!("translator_layout.py");
const RUNNER_PIPELINE: &str = include_str!("translator_pipeline.py");
const PROMPT: &str = "学术文献英译中专家：译文准确流畅。\
保留作者/机构/期刊/图表号/文献引用(如Smith et al.,2015)、基因蛋白缩写、拉丁学名、单位及全部公式占位符标签不变；术语统一；仅输出译文。";
const CLAIMS: &str = ".claims.json";
/// A claim holds this long (seconds) unless its device renews it.
const LEASE: u64 = 90 * 60;
const HEARTBEAT: u64 = 30 * 60;
/// A newly arrived paper waits this long, so the device it came from can claim it first.
const SETTLE: Duration = Duration::from_secs(3 * 60);
const FIRST_PASS: Duration = Duration::from_secs(45);
const PASS: Duration = Duration::from_secs(2 * 60);
/// A paper that fails by itself (not the model) is left alone after this many tries.
const ATTEMPTS: u32 = 3;
/// Maximum papers translated concurrently so ONNX layout/typesetting overlaps with LLM I/O.
const MAX_CONCURRENT_JOBS: usize = 2;
/// Background auto-translation skips books/theses above these limits so unattended scans
/// never burn quota; opening a paper in the Translation tab still translates it on demand.
const BG_AUTO_MAX_BYTES: u64 = 25 * 1024 * 1024;
const BG_AUTO_MAX_PAGES: u32 = 80;

/// What the translation pane shows: the translated PDF, progress, or why it is waiting.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `done`, `translating`, `waiting`, `paused` or `failed`.
    state: &'static str,
    /// 0–100 while translating.
    progress: f64,
    /// Current engine stage while translating (e.g. layout parsing, translating, saving PDF).
    #[serde(skip_serializing_if = "Option::is_none")]
    stage: Option<String>,
    /// Waiting in this device's queue: how many papers go first, the running one included.
    #[serde(skip_serializing_if = "Option::is_none")]
    ahead: Option<usize>,
    /// Why it is paused or failed, in the user's words.
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    /// Paused: seconds until it tries again by itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_in: Option<u64>,
    /// Paused: what stopped it (see [`Pause`]), so the pane can offer the way out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pause: Option<&'static str>,
}

impl Status {
    fn new(state: &'static str, progress: f64) -> Self {
        Self {
            state,
            progress,
            stage: None,
            ahead: None,
            pause: None,
            reason: None,
            resume_in: None,
        }
    }
    fn translating(progress: f64, stage: Option<String>) -> Self {
        Self {
            stage,
            ..Self::new("translating", progress)
        }
    }
    fn paused(pause: &Pause, resume_in: Duration) -> Self {
        Self {
            reason: Some(pause.reason.clone()),
            resume_in: Some(resume_in.as_secs()),
            pause: Some(pause.kind),
            ..Self::new("paused", 0.0)
        }
    }
    fn failed() -> Self {
        Self {
            reason: Some(format!("试了 {ATTEMPTS} 次都没有翻译成功。")),
            ..Self::new("failed", 0.0)
        }
    }
}

#[derive(Clone)]
struct Job {
    project: String,
    fingerprint: String,
    source: PathBuf,
    target: PathBuf,
    ignore_cache: bool,
    target_lang: String,
}

/// The papers one device is about to translate, in that library's translations folder.
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
struct Claims {
    device: String,
    /// When the device last renewed the claim (Unix seconds).
    at: u64,
    /// Fingerprint → `queued` or `running`.
    papers: BTreeMap<String, String>,
}

/// What this device remembers, in its data folder.
#[derive(Serialize, Deserialize, Default)]
struct Local {
    /// Per project, the papers that were already there when this device first looked;
    /// they wait behind papers that arrive later.
    #[serde(default)]
    known: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    failures: BTreeMap<String, u32>,
    /// The engine those failures happened with; a new one tries the papers again.
    #[serde(default)]
    engine: String,
}

/// The engine as shipped: its folder, the interpreter inside it and its build stamp.
struct Engine {
    dir: PathBuf,
    executable: PathBuf,
    stamp: String,
}

enum Failure {
    /// The model or the engine is unavailable: wait and try the same paper again.
    Model(String),
    /// This paper could not be translated.
    Paper,
    Stopped,
}

struct RunningJob {
    job: Job,
    progress: f64,
    stage: Option<String>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
struct Inner {
    queue: VecDeque<Job>,
    running: Vec<RunningJob>,
    /// Papers someone opened in translation, most recently requested first.
    wanted: Vec<String>,
    /// Background jobs preempted by a user-opened paper so they return cleanly to the queue.
    preempted: HashSet<String>,
    first_seen: HashMap<String, Instant>,
    paused_until: Option<Instant>,
    /// Why the work is paused, as the pane says it.
    pause_reason: Option<Pause>,
    /// An official-model token the server turned down; the next one is fetched fresh.
    stale_token: Option<String>,
    /// Active official model substituted after a saved official model id was retired on the server.
    official_fallback: Option<String>,
    active_workers: usize,
    /// What this device last wrote to each claim file, and when.
    written: HashMap<PathBuf, (BTreeMap<String, String>, u64)>,
}

impl Inner {
    fn is_wanted(&self, fingerprint: &str) -> bool {
        self.wanted.iter().any(|fp| fp == fingerprint)
    }

    fn is_running_fingerprint(&self, fingerprint: &str) -> bool {
        self.running
            .iter()
            .any(|r| r.job.fingerprint == fingerprint)
    }

    /// Promotes `fingerprint` to the front of wanted papers and the pending queue.
    /// If `direct_job` is supplied and the paper is not yet queued or running, inserts it
    /// directly at the front so opening a paper starts immediately without waiting for `pass()`.
    /// If all concurrent worker slots are occupied by background jobs, preempts the lowest-progress
    /// background paper cleanly (its finished paragraphs stay in the SQLite paragraph cache).
    fn prioritize_wanted_with_job(&mut self, fingerprint: String, direct_job: Option<Job>) -> bool {
        let already_front = self.wanted.first().is_some_and(|fp| fp == &fingerprint);
        if !already_front {
            self.wanted.retain(|fp| fp != &fingerprint);
            self.wanted.insert(0, fingerprint.clone());
        }
        let is_running_same = self.is_running_fingerprint(&fingerprint);
        let mut queue_changed = false;
        if let Some(pos) = self
            .queue
            .iter()
            .position(|job| job.fingerprint == fingerprint)
        {
            if let Some(mut job) = self.queue.remove(pos) {
                if let Some(direct) = direct_job {
                    job.ignore_cache = job.ignore_cache || direct.ignore_cache;
                    job.target_lang = direct.target_lang;
                }
                self.queue.push_front(job);
                if pos > 0 {
                    queue_changed = true;
                }
            }
        } else if !is_running_same {
            if let Some(job) = direct_job {
                self.queue.push_front(job);
                queue_changed = true;
            }
        }
        let preempted = self.preempt_background_for(&fingerprint);
        !already_front || queue_changed || preempted
    }

    /// Stops one currently running background (non-wanted) job when all slots are busy (or
    /// when a single background job is running and we want immediate responsiveness), picking
    /// the lowest-progress background job to minimize wasted CPU work.
    fn preempt_background_for(&mut self, wanted_fingerprint: &str) -> bool {
        if self.is_running_fingerprint(wanted_fingerprint) {
            return false;
        }
        let candidate_idx = self
            .running
            .iter()
            .enumerate()
            .filter(|(_, r)| {
                r.job.fingerprint != wanted_fingerprint && !self.is_wanted(&r.job.fingerprint)
            })
            .min_by(|(_, a), (_, b)| {
                a.progress
                    .partial_cmp(&b.progress)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .map(|(idx, _)| idx);
        let Some(idx) = candidate_idx else {
            return false;
        };
        let running = &self.running[idx];
        if !running.stop.swap(true, Ordering::SeqCst) {
            self.preempted.insert(running.job.fingerprint.clone());
            return true;
        }
        false
    }

    fn remove_wanted(&mut self, fingerprint: &str) {
        self.wanted.retain(|fp| fp != fingerprint);
    }
}

#[derive(Default)]
pub struct TranslatorState {
    inner: Mutex<Inner>,
    wake: Mutex<Option<mpsc::Sender<()>>>,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// The OpenAI-compatible address pdf2zh-next calls for a model.
fn base_url(model: &Model) -> Result<String, String> {
    let endpoint = model.endpoint.trim().trim_end_matches('/');
    let url = tauri::Url::parse(endpoint).map_err(|_| "模型地址无效。".to_string())?;
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    let url: String = match model.provider.as_str() {
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai".into(),
        "ollama" => format!("{origin}/v1"),
        _ => {
            let path = ["/chat/completions", "/responses", "/models", "/messages"]
                .iter()
                .find_map(|suffix| path.strip_suffix(suffix))
                .unwrap_or(path);
            format!("{origin}{}", if path.is_empty() { "/v1" } else { path })
        }
    };
    // The official service gives translation its own allowance, apart from conversations.
    Ok(if model.official && url.ends_with("/v1") {
        format!("{url}/translate")
    } else {
        url
    })
}

/// The engine in the persistent runtimes store, the installer, or (while developing) `release-resources`.
fn engine<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<Engine> {
    let id = crate::platform::runtimes::RuntimeId::Babeldoc;
    let bundled = crate::platform::runtimes::bundled_dir_for(app, id);
    let development = crate::platform::runtimes::dev_dir_for(id);
    let dir = crate::platform::runtimes::resolve_dir(
        id,
        bundled.as_deref(),
        Some(development.as_path()),
    )?;
    let stamp: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("capsio-babeldoc.json")).ok()?).ok()?;
    let relative = Path::new(stamp["executable"].as_str()?);
    if !relative
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    dir.join(relative).is_file().then(|| Engine {
        executable: relative.to_path_buf(),
        stamp: stamp["stamp"].as_str().unwrap_or_default().to_string(),
        dir,
    })
}

fn quarantined(path: &Path) -> bool {
    Command::new("/usr/bin/xattr")
        .args(["-p", "com.apple.quarantine"])
        .arg(path)
        .output()
        .is_ok_and(|output| output.status.success())
}

/// Where a bundled component runs from. macOS refuses code carrying the download
/// quarantine of an app that is not notarized, which Capsio cannot be yet. A quarantined
/// component is cloned into `copies` in the data folder (an APFS clone takes no extra
/// space), the mark taken off the copy, and run from there; once per stamp, without
/// asking anything. Used for this engine and for the selection translator.
pub(crate) fn runnable(
    dir: &Path,
    executable: &Path,
    stamp: &str,
    copies: &Path,
) -> Result<PathBuf, String> {
    if !cfg!(target_os = "macos") || !quarantined(&dir.join(executable)) {
        return Ok(dir.to_path_buf());
    }
    let copy = copies.join(stamp.chars().take(16).collect::<String>());
    if copy.join(".ready").is_file() {
        return Ok(copy);
    }
    // Older versions and an interrupted copy go first.
    let _ = std::fs::remove_dir_all(copies);
    std::fs::create_dir_all(copies).map_err(|e| e.to_string())?;
    let partial = copies.join("partial");
    let copied = |flags: &str| {
        Command::new("/bin/cp")
            .arg(flags)
            .arg(dir)
            .arg(&partial)
            .status()
            .is_ok_and(|status| status.success())
    };
    // `cp -c` clones on APFS; on another volume a plain copy does the job.
    if !copied("-cR") {
        let _ = std::fs::remove_dir_all(&partial);
        if !copied("-R") {
            return Err("无法复制翻译组件。".into());
        }
    }
    let _ = Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(&partial)
        .status();
    if quarantined(&partial.join(executable)) {
        return Err("无法去掉翻译组件的下载隔离标记。".into());
    }
    std::fs::rename(&partial, &copy).map_err(|e| e.to_string())?;
    std::fs::write(copy.join(".ready"), stamp).map_err(|e| e.to_string())?;
    Ok(copy)
}

fn base<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> PathBuf {
    app.state::<crate::platform::data_location::DataLocation>()
        .container
        .join("translator")
}

/// Why translations failed, kept for diagnosis; nobody is shown it.
fn log(base: &Path, line: &str) {
    let path = base.join("translator.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 256 * 1024) {
        let _ = std::fs::remove_file(&path);
    }
    let _ = std::fs::create_dir_all(base);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let tail: String = line
            .chars()
            .rev()
            .take(600)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let _ = writeln!(
            file,
            "{} {}",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
            tail.replace('\n', " ")
        );
    }
}

/// The model translation calls: the assistant's, or another saved one for a ChatGPT sign-in.
fn model<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<Model, String> {
    let (stale, fallback) = {
        let state = app.state::<TranslatorState>();
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        (inner.stale_token.take(), inner.official_fallback.clone())
    };
    let mut resolved = crate::ai::background_model(app, stale.as_deref(), true)?;
    if resolved.official {
        if let Some(replacement) = fallback {
            resolved.model = replacement;
        }
    }
    Ok(resolved)
}

/// Whether the model service rejected the requested model id as retired/missing or disallowed by plan.
fn model_unavailable(message: &str) -> bool {
    let lower = message.to_lowercase();
    [
        "model_not_found",
        "model_not_in_plan",
        "不存在或已下架",
        "还没有可用的官方模型",
    ]
    .iter()
    .any(|word| lower.contains(word))
}

/// Whether an error is about the model service (quota, key, network) rather than the paper.
fn model_trouble(message: &str) -> bool {
    let lower = message.to_lowercase();
    [
        "401",
        "402",
        "403",
        "404",
        "429",
        "500",
        "502",
        "503",
        "504",
        "insufficient",
        "quota",
        "rate limit",
        "ratelimit",
        "unauthorized",
        "authentication",
        "permissiondenied",
        "apiconnection",
        "apitimeout",
        "timed out",
        "timeout",
        "connection",
        "notfounderror",
        "internalservererror",
        "余额",
        "额度",
        "点数",
    ]
    .iter()
    .any(|word| lower.contains(word))
}

/// Looks over the literature folders again soon, for example after a file arrived.
pub(crate) fn wake<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(sender) = app
        .try_state::<TranslatorState>()
        .and_then(|state| state.wake.lock().ok().and_then(|s| s.clone()))
    {
        let _ = sender.send(());
    }
}

/// Clears any pause caused by an earlier model failure and wakes the worker after
/// the default AI model or independent translation model changes.
pub(crate) fn refresh_model<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(state) = app.try_state::<TranslatorState>() else {
        return;
    };
    if let Ok(mut inner) = state.inner.lock() {
        inner.paused_until = None;
        inner.pause_reason = None;
        inner.stale_token = None;
        inner.official_fallback = None;
    }
    wake(app);
}

fn notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, job: &Job, status: Status) {
    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
        if let Some(running) = inner
            .running
            .iter_mut()
            .find(|r| r.job.fingerprint == job.fingerprint)
        {
            running.progress = status.progress;
            running.stage = status.stage.clone();
        }
    }
    let _ = app.emit(
        "translation-progress",
        serde_json::json!({
            "projectId": job.project,
            "fingerprint": job.fingerprint,
            "status": status,
        }),
    );
}

/// Stops any active full-text translation jobs cleanly (e.g., before updating the app or
/// hot-swapping the bundled `babeldoc` runtime) and waits briefly for Python subprocesses
/// to exit so file handles inside the runtime directory are released.
pub fn stop_active<R: tauri::Runtime>(app: &tauri::AppHandle<R>, hold_for: Duration) {
    let Some(translator) = app.try_state::<TranslatorState>() else {
        return;
    };
    let had_running = {
        let Ok(mut inner) = translator.inner.lock() else {
            return;
        };
        let hold_until = Instant::now() + hold_for;
        if inner
            .paused_until
            .is_none_or(|current| current < hold_until)
        {
            inner.paused_until = Some(hold_until);
        }
        let fps: Vec<String> = inner
            .running
            .iter()
            .map(|running| {
                running.stop.store(true, Ordering::SeqCst);
                running.job.fingerprint.clone()
            })
            .collect();
        let any = !fps.is_empty();
        for fp in fps {
            inner.preempted.insert(fp);
        }
        any
    };
    if !had_running {
        return;
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        let still_running = translator
            .inner
            .lock()
            .is_ok_and(|inner| !inner.running.is_empty());
        if !still_running {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `failures`: how often this device failed on the paper (see `Local`).
fn status(state: &TranslatorState, target: &Path, fingerprint: &str, failures: u32) -> Status {
    if target.is_file() {
        return Status::new("done", 100.0);
    }
    let Ok(inner) = state.inner.lock() else {
        return Status::new("waiting", 0.0);
    };
    if let Some(running) = inner
        .running
        .iter()
        .find(|r| r.job.fingerprint == fingerprint)
    {
        return Status::translating(running.progress, running.stage.clone());
    }
    let queued = inner
        .queue
        .iter()
        .position(|job| job.fingerprint == fingerprint);
    if let (Some(until), true) = (
        inner.paused_until,
        queued.is_some() || inner.is_wanted(fingerprint),
    ) {
        let pause = inner.pause_reason.clone().unwrap_or(Pause {
            reason: "模型暂时不可用，稍后自动重试".into(),
            rest: Duration::ZERO,
            kind: "other",
        });
        return Status::paused(&pause, until.saturating_duration_since(Instant::now()));
    }
    match queued {
        Some(index) => Status {
            ahead: Some(index + inner.running.len()),
            ..Status::new("waiting", 0.0)
        },
        None if failures >= ATTEMPTS => Status::failed(),
        // Not in the queue yet, or another device is translating it.
        None => Status::new("waiting", 0.0),
    }
}

/// Where a translation being redone waits, on this device only, until the new one is done.
fn replaced(base: &Path, fingerprint: &str) -> PathBuf {
    base.join("replaced").join(format!("{fingerprint}.pdf"))
}

fn copy_atomic(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(folder) = to.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let partial = to.with_extension("partial");
    std::fs::copy(from, &partial).and_then(|_| std::fs::rename(&partial, to))
}

fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(folder) = to.parent() {
        std::fs::create_dir_all(folder)?;
    }
    // The translations folder may be on another drive than Capsio's data.
    std::fs::rename(from, to)
        .or_else(|_| std::fs::copy(from, to).and_then(|_| std::fs::remove_file(from)))
}

#[cfg(test)]
mod tests {
    use super::worker::{estimate_pdf_page_count, exceeds_background_auto_limit};
    use super::*;

    fn model(provider: &str, endpoint: &str) -> Model {
        Model {
            provider: provider.into(),
            endpoint: endpoint.into(),
            model: "m".into(),
            api_key: String::new(),
            official: false,
        }
    }

    #[test]
    fn every_provider_reaches_an_openai_compatible_address() {
        assert_eq!(
            base_url(&model("openai", "https://api.openai.com/v1")).unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            base_url(&model("openai", "https://124.221.115.83:8443")).unwrap(),
            "https://124.221.115.83:8443/v1"
        );
        assert_eq!(
            base_url(&model(
                "openai",
                "https://sub.acadwrite.cn/v1/chat/completions"
            ))
            .unwrap(),
            "https://sub.acadwrite.cn/v1"
        );
        assert_eq!(
            base_url(&model("ollama", "http://127.0.0.1:11434")).unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        assert!(base_url(&model(
            "gemini",
            "https://generativelanguage.googleapis.com/v1beta"
        ))
        .unwrap()
        .ends_with("/openai"));
        assert!(base_url(&model("openai", "not a url")).is_err());
        let official = Model {
            official: true,
            ..model("openai", "https://124.221.115.83:8443")
        };
        assert_eq!(
            base_url(&official).unwrap(),
            "https://124.221.115.83:8443/v1/translate"
        );
    }

    fn claims(device: &str, at: u64, papers: &[(&str, &str)]) -> Claims {
        Claims {
            device: device.into(),
            at,
            papers: papers
                .iter()
                .map(|(fp, state)| (fp.to_string(), state.to_string()))
                .collect(),
        }
    }

    #[test]
    fn devices_of_one_account_translate_each_paper_once() {
        let at = 10_000;
        let others = [
            claims("b", at - 60, &[("p1", "queued"), ("p2", "running")]),
            claims("z", at - 60, &[("p3", "queued")]),
            claims("a", at - LEASE - 1, &[("p4", "running")]),
        ];
        // A device earlier in order that queued it first keeps it; a later one gives way.
        assert!(taken(&others, "c", "p1", at, false));
        assert!(!taken(&others, "a", "p1", at, false));
        assert!(!taken(&others, "c", "p3", at, false));
        // A translation under way is never repeated, even for someone who opened it.
        assert!(taken(&others, "a", "p2", at, true));
        // Someone waiting does not wait behind a queue on another device.
        assert!(!taken(&others, "c", "p1", at, true));
        // A device that stopped renewing its claim loses it.
        assert!(!taken(&others, "c", "p4", at, false));
        // A device's own claim file is not someone else's.
        assert!(!taken(&others, "b", "p1", at, false));
    }

    #[test]
    fn claim_files_round_trip_and_disappear_when_empty() {
        let dir = tempfile::tempdir().unwrap();
        let mine = claims("device-1", 5, &[("p1", "queued")]);
        write_claims(dir.path(), &mine).unwrap();
        std::fs::write(dir.path().join("broken.claims.json"), "{").unwrap();
        std::fs::write(dir.path().join("p1.pdf"), "%PDF-").unwrap();
        assert_eq!(claims_of(dir.path()), vec![mine.clone()]);
        assert!(!dir.path().join("device-1.claims.partial").exists());
        write_claims(dir.path(), &claims("device-1", 6, &[])).unwrap();
        assert!(!dir.path().join("device-1.claims.json").exists());
    }

    #[test]
    fn an_engine_without_the_download_mark_runs_where_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine {
            dir: dir.path().join("babeldoc"),
            executable: PathBuf::from("python/python.exe"),
            stamp: "abc".into(),
        };
        let copies = dir.path().join("engine");
        let run = runnable(&engine.dir, &engine.executable, &engine.stamp, &copies);
        assert_eq!(run.unwrap(), engine.dir);
        assert!(!dir.path().join("engine").exists());
    }

    #[test]
    fn the_diagnostic_log_stays_small_and_on_one_line_per_failure() {
        let dir = tempfile::tempdir().unwrap();
        log(dir.path(), "first\nsecond");
        log(dir.path(), &"x".repeat(2000));
        let text = std::fs::read_to_string(dir.path().join("translator.log")).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(text.lines().next().unwrap().ends_with("first second"));
        assert!(text.lines().nth(1).unwrap().len() < 700);
    }

    #[test]
    fn the_pane_hears_its_place_in_the_queue_a_pause_and_why_or_that_it_failed() {
        let dir = tempfile::tempdir().unwrap();
        let job = |name: &str| Job {
            project: "p".into(),
            fingerprint: name.into(),
            source: dir.path().join(format!("{name}.src.pdf")),
            target: dir.path().join(format!("{name}.pdf")),
            ignore_cache: false,
            target_lang: "zh-CN".into(),
        };
        let state = TranslatorState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.running.push(RunningJob {
                job: job("a"),
                progress: 40.0,
                stage: None,
                stop: Arc::new(AtomicBool::new(false)),
            });
            inner.queue = VecDeque::from([job("b"), job("c")]);
        }
        let target = |name: &str| dir.path().join(format!("{name}.pdf"));
        assert_eq!(
            status(&state, &target("a"), "a", 0),
            Status::new("translating", 40.0)
        );
        assert_eq!(status(&state, &target("c"), "c", 0).ahead, Some(2));
        // Not queued here and given up on after three tries.
        assert_eq!(status(&state, &target("d"), "d", ATTEMPTS).state, "failed");
        assert_eq!(
            status(&state, &target("d"), "d", 1),
            Status::new("waiting", 0.0)
        );
        {
            let mut inner = state.inner.lock().unwrap();
            inner.paused_until = Some(Instant::now() + Duration::from_secs(600));
            inner.pause_reason = Some(pause_for(
                "Error code: 429 - Too Many Requests",
                chrono::Utc::now(),
            ));
        }
        let paused = status(&state, &target("b"), "b", 0);
        assert_eq!(paused.state, "paused");
        assert_eq!(paused.reason.as_deref(), Some("请求太频繁，稍后自动继续"));
        assert_eq!(paused.pause, Some("busy"));
        assert!(paused.resume_in.is_some_and(|seconds| seconds > 590));
        std::fs::write(target("b"), "%PDF-").unwrap();
        assert_eq!(
            status(&state, &target("b"), "b", 0),
            Status::new("done", 100.0)
        );
    }

    #[test]
    fn pauses_say_what_stopped_the_translation_and_wait_as_long_as_it_takes() {
        // 2026-11-27 14:10 in China.
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-27T06:10:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let kind = |message: &str| pause_for(message, now).kind;
        // What the engine reports when the official service refuses (server/src/billing).
        let daily = pause_for(
            "RateLimitError: Error code: 429 - {'error': '今天的用量已到单日上限 1000 点，明天 0 点恢复。', 'code': 'daily_limit'}",
            now,
        );
        assert_eq!(daily.kind, "daily");
        assert!(daily.reason.contains("单日上限"));
        // It waits for a minute past midnight in China, not two minutes at a time.
        assert_eq!(daily.rest, Duration::from_secs((9 * 60 + 51) * 60));
        assert_eq!(
            kind("Error code: 402 - {'error': '官方模型额度已用完。', 'code': 'quota_exhausted'}"),
            "quota"
        );
        assert_eq!(kind("Error code: 403 - {'error': 'GPT-6 只对专业版开放。', 'code': 'model_not_in_plan'}"), "plan");
        let missing = pause_for(
            "404 model_not_found 官方模型“gpt-6.2-sol”不存在或已下架。",
            now,
        );
        assert_eq!(missing.kind, "model");
        assert!(missing.reason.contains("更换翻译模型"));
        assert!(model_unavailable(
            "404 model_not_found 官方模型“gpt-6.2-sol”不存在或已下架。"
        ));
        assert!(model_unavailable("model_not_in_plan"));
        assert!(!model_unavailable("429 rate_limited"));
        let busy = pause_for(
            "Error code: 429 - {'error': '请求太频繁，请稍后再试。', 'code': 'rate_limited'}",
            now,
        );
        assert_eq!((busy.kind, busy.rest), ("busy", Duration::from_secs(120)));
        // Other services' quotas answer 429 or 402 as well; they are the user's own account.
        assert_eq!(
            kind("RateLimitError: Error code: 429 - insufficient_quota"),
            "account"
        );
        assert_eq!(kind("Error code: 402 - Insufficient Balance"), "account");
        assert_eq!(kind("HTTP 401 Unauthorized"), "account");
        assert_eq!(kind("Error code: 503 - channel_unavailable"), "busy");
        assert_eq!(kind("APIConnectionError: Connection error."), "network");
        assert_eq!(
            pause_for("请先在设置里选择 AI 模型", now).reason,
            "请先在设置里选择 AI 模型"
        );
        assert_eq!(
            pause_for("Traceback (most recent call last): KeyError", now).reason,
            "模型暂时不可用，稍后自动重试"
        );
    }

    #[test]
    fn quota_and_network_trouble_pause_instead_of_failing_the_paper() {
        assert!(model_trouble("Error code: 402 - insufficient balance"));
        assert!(model_trouble("RateLimitError: Error code: 429"));
        assert!(model_trouble("APIConnectionError: Connection error."));
        assert!(model_trouble("模型额度不足"));
        assert!(!model_trouble("ValueError: cannot parse page 3"));
    }

    /// Translates a PDF with the engine in `release-resources/babeldoc`:
    /// `CAPSIO_TRANSLATE_HOME=… CAPSIO_TRANSLATE_PDF=… CAPSIO_TRANSLATE_KEY=…
    /// CAPSIO_TRANSLATE_BASE=… CAPSIO_TRANSLATE_MODEL=… cargo test -p capsio -- --ignored live_translation`
    #[test]
    #[ignore]
    fn live_translation() {
        let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name}"));
        let engine = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("release-resources")
            .join("babeldoc");
        let stamp: serde_json::Value =
            serde_json::from_slice(&std::fs::read(engine.join("capsio-babeldoc.json")).unwrap())
                .unwrap();
        let python = engine.join(stamp["executable"].as_str().unwrap());
        let base = PathBuf::from(var("CAPSIO_TRANSLATE_HOME")).join("translator");
        let target = base.join("out").join("translated.pdf");
        let _ = std::fs::remove_file(&target);
        let job = Job {
            project: "p".into(),
            fingerprint: "f".repeat(64),
            source: PathBuf::from(var("CAPSIO_TRANSLATE_PDF")),
            target: target.clone(),
            ignore_cache: false,
            target_lang: "zh-CN".into(),
        };
        let model = Model {
            provider: "openai".into(),
            endpoint: var("CAPSIO_TRANSLATE_BASE"),
            model: var("CAPSIO_TRANSLATE_MODEL"),
            api_key: var("CAPSIO_TRANSLATE_KEY"),
            official: false,
        };
        let started = Instant::now();
        run_engine(
            &python,
            &engine.join("assets"),
            &base,
            &job,
            &model,
            1,
            &AtomicBool::new(false),
            |value, stage| println!("progress {value:.0} {:?}", stage),
        )
        .unwrap();
        println!(
            "translated in {:?}: {} bytes",
            started.elapsed(),
            std::fs::metadata(&target).unwrap().len()
        );
    }

    #[test]
    fn reads_progress_stage_metrics_and_end_from_runner_log() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("run.log");
        std::fs::write(&log, "rich noise\n{\"type\": \"progress\", \"value\": 12.5, \"stage\": \"Parse Page Layout\"}\nmore\n{\"type\": \"progress\", \"value\": 40}\n").unwrap();
        assert_eq!(read_events(&log), (Some((40.0, None)), None));
        std::fs::write(
            &log,
            "{\"type\": \"progress\", \"value\": 55.0, \"stage\": \"Translate Paragraphs\"}\n{\"type\": \"done\", \"path\": \"C:/w/paper.zh-CN.mono.pdf\", \"metrics\": {\"elapsed_s\": 12.4, \"batches\": 9, \"prompt\": 8200, \"cache_hit_prompt\": 5100, \"completion\": 3400, \"cache_hits\": 6, \"dedup_hits\": 14, \"skipped\": 32, \"fallbacks\": 0}}\n",
        )
        .unwrap();
        let (progress, end) = read_events(&log);
        assert_eq!(progress, Some((55.0, Some("Translate Paragraphs".into()))));
        assert_eq!(end, Some(Ok("C:/w/paper.zh-CN.mono.pdf".into())));
        assert_eq!(untranslated(&log), 0);
        let summary = done_metrics(&log).unwrap();
        assert!(summary.contains("elapsed_s=12.4"));
        assert!(summary.contains("batches=9"));
        assert!(summary.contains("dedup_hits=14"));
        std::fs::write(
            &log,
            "{\"type\": \"progress\", \"value\": 99.0, \"stage\": \"Retry\"}\n{\"type\": \"done\", \"path\": \"C:/w/p.pdf\", \"untranslated\": 3}\n",
        )
        .unwrap();
        assert_eq!(read_events(&log).1, Some(Ok("C:/w/p.pdf".into())));
        assert_eq!(untranslated(&log), 3);
        // Incremental reader parses appended chunks and preserves structured error kind.
        let mut inc = EventReader::default();
        std::fs::write(
            &log,
            "{\"type\": \"progress\", \"value\": 15.0, \"stage\": \"Parse Page Layout\"}\n",
        )
        .unwrap();
        inc.poll(&log);
        assert_eq!(inc.progress, Some((15.0, Some("Parse Page Layout".into()))));
        {
            let mut f = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
            writeln!(
                f,
                "{{\"type\": \"error\", \"kind\": \"paper\", \"message\": \"malformed xref 404\"}}"
            )
            .unwrap();
        }
        inc.finish(&log);
        assert_eq!(
            inc.end,
            Some(Err(RunError::classified(
                "malformed xref 404",
                Some("paper".into())
            )))
        );
    }

    #[test]
    fn prioritizing_wanted_paper_promotes_it_and_preempts_lowest_progress_background_job() {
        let mut inner = Inner::default();
        let make = |fp: &str| Job {
            project: "p".into(),
            fingerprint: fp.into(),
            source: PathBuf::from(format!("{fp}.pdf")),
            target: PathBuf::from(format!("{fp}.out.pdf")),
            ignore_cache: false,
            target_lang: "zh-CN".into(),
        };
        let bg_high = Arc::new(AtomicBool::new(false));
        let bg_low = Arc::new(AtomicBool::new(false));
        inner.running.push(RunningJob {
            job: make("bg-high"),
            progress: 75.0,
            stage: None,
            stop: bg_high.clone(),
        });
        inner.running.push(RunningJob {
            job: make("bg-low"),
            progress: 12.0,
            stage: None,
            stop: bg_low.clone(),
        });
        inner.queue.push_back(make("a"));
        inner.queue.push_back(make("b"));
        inner.queue.push_back(make("c"));
        assert!(inner.prioritize_wanted_with_job("c".into(), None));
        assert!(bg_low.load(Ordering::SeqCst));
        assert!(!bg_high.load(Ordering::SeqCst));
        assert!(inner.preempted.contains("bg-low"));
        assert_eq!(inner.wanted, vec!["c".to_string()]);
        assert_eq!(
            inner
                .queue
                .iter()
                .map(|j| j.fingerprint.as_str())
                .collect::<Vec<_>>(),
            vec!["c", "a", "b"]
        );
        // Direct job insertion puts an unqueued wanted paper straight at queue front.
        assert!(inner.prioritize_wanted_with_job("urgent".into(), Some(make("urgent"))));
        assert_eq!(inner.queue.front().unwrap().fingerprint, "urgent");
        assert!(!inner.prioritize_wanted_with_job("urgent".into(), None));
    }

    #[test]
    fn target_language_auto_mode_and_concurrency_budget_respect_policy() {
        let zh_default = serde_json::json!({ "settings": {} });
        assert_eq!(resolve_target_lang(&zh_default), "zh-CN");
        assert_eq!(resolve_auto_mode(&zh_default, "zh-CN"), "new");

        let en_ui = serde_json::json!({ "settings": { "uiLanguage": "en" } });
        assert_eq!(resolve_auto_mode(&en_ui, "zh-CN"), "open");

        let en_target = serde_json::json!({ "settings": { "translationTargetLang": "en" } });
        assert_eq!(resolve_target_lang(&en_target), "en");
        assert_eq!(resolve_auto_mode(&en_target, "en"), "open");

        let explicit_all = serde_json::json!({
            "settings": { "translationTargetLang": "ja", "translationAutoMode": "all" }
        });
        assert_eq!(resolve_target_lang(&explicit_all), "ja");
        assert_eq!(resolve_auto_mode(&explicit_all, "ja"), "all");
        assert!(prompt_for_language("ja").contains("ja"));

        assert_eq!(concurrency_budget(true, 1), 8);
        assert_eq!(concurrency_budget(true, 2), 4);
        assert_eq!(concurrency_budget(false, 1), 16);
        assert_eq!(concurrency_budget(false, 2), 8);
    }

    #[test]
    fn background_auto_limit_skips_oversized_books_by_page_count() {
        let dir = tempfile::tempdir().unwrap();
        let paper = dir.path().join("paper.pdf");
        std::fs::write(
            &paper,
            b"%PDF-1.7\n1 0 obj << /Type /Pages /Count 14 /Kids [] >> endobj\n",
        )
        .unwrap();
        assert_eq!(
            estimate_pdf_page_count(&std::fs::read(&paper).unwrap()),
            Some(14)
        );
        assert!(exceeds_background_auto_limit(&paper).is_none());

        let thesis = dir.path().join("thesis.pdf");
        std::fs::write(
            &thesis,
            b"%PDF-1.7\n1 0 obj << /Type /Pages /Count 180 /Kids [] >> endobj\n",
        )
        .unwrap();
        assert_eq!(
            estimate_pdf_page_count(&std::fs::read(&thesis).unwrap()),
            Some(180)
        );
        assert!(exceeds_background_auto_limit(&thesis).is_some());
    }
}
