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

const RUNNER: &str = include_str!("translator_run.py");
const RUNNER_CORE: &str = include_str!("translator_core.py");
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
    /// True when a local first-pages preview PDF is already readable while full translation finishes.
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_ready: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_pages: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_pages: Option<u32>,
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
            preview_ready: None,
            preview_pages: None,
            total_pages: None,
        }
    }
    fn translating(progress: f64, stage: Option<String>) -> Self {
        Self {
            stage,
            ..Self::new("translating", progress)
        }
    }
    fn translating_with_preview(
        progress: f64,
        stage: Option<String>,
        preview: Option<(u32, u32)>,
    ) -> Self {
        let mut status = Self::translating(progress, stage);
        if let Some((pages, total)) = preview {
            status.preview_ready = Some(true);
            status.preview_pages = Some(pages);
            status.total_pages = Some(total);
        }
        status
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
    preview: Option<(u32, u32)>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
struct Inner {
    queue: VecDeque<Job>,
    running: Option<RunningJob>,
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
    worker: bool,
    /// What this device last wrote to each claim file, and when.
    written: HashMap<PathBuf, (BTreeMap<String, String>, u64)>,
}

impl Inner {
    fn is_wanted(&self, fingerprint: &str) -> bool {
        self.wanted.iter().any(|fp| fp == fingerprint)
    }

    /// Promotes `fingerprint` to the front of wanted papers and the pending queue.
    /// If `direct_job` is supplied and the paper is not yet queued or running, inserts it
    /// directly at the front so opening a paper starts immediately without waiting for `pass()`.
    /// If a non-wanted background paper is currently running, preempts it cleanly (its finished
    /// paragraphs stay in the SQLite paragraph cache).
    fn prioritize_wanted_with_job(&mut self, fingerprint: String, direct_job: Option<Job>) -> bool {
        let already_front = self.wanted.first().is_some_and(|fp| fp == &fingerprint);
        if !already_front {
            self.wanted.retain(|fp| fp != &fingerprint);
            self.wanted.insert(0, fingerprint.clone());
        }
        let is_running_same = self
            .running
            .as_ref()
            .is_some_and(|r| r.job.fingerprint == fingerprint);
        let mut queue_changed = false;
        if let Some(pos) = self
            .queue
            .iter()
            .position(|job| job.fingerprint == fingerprint)
        {
            if pos > 0 {
                if let Some(job) = self.queue.remove(pos) {
                    self.queue.push_front(job);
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

    #[cfg(test)]
    fn prioritize_wanted(&mut self, fingerprint: String) -> bool {
        self.prioritize_wanted_with_job(fingerprint, None)
    }

    /// Stops a currently running background (non-wanted) job so the user's opened paper runs next.
    fn preempt_background_for(&mut self, wanted_fingerprint: &str) -> bool {
        let should_preempt = self.running.as_ref().is_some_and(|r| {
            r.job.fingerprint != wanted_fingerprint && !self.is_wanted(&r.job.fingerprint)
        });
        if should_preempt {
            if let Some(r) = self.running.as_ref() {
                if !r.stop.swap(true, Ordering::SeqCst) {
                    self.preempted.insert(r.job.fingerprint.clone());
                    return true;
                }
            }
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

fn notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, job: &Job, mut status: Status) {
    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
        if let Some(running) = inner.running.as_mut() {
            if running.job.fingerprint == job.fingerprint {
                running.progress = status.progress;
                running.stage = status.stage.clone();
                if let (Some(pages), Some(total)) = (status.preview_pages, status.total_pages) {
                    running.preview = Some((pages, total));
                } else if status.state == "translating" {
                    if let Some((pages, total)) = running.preview {
                        status.preview_ready = Some(true);
                        status.preview_pages = Some(pages);
                        status.total_pages = Some(total);
                    }
                }
            }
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

/// Stops any active full-text translation job cleanly (e.g., before updating the app or
/// hot-swapping the bundled `babeldoc` runtime) and waits briefly for the Python subprocess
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
        if let Some(fp) = inner.running.as_ref().map(|running| {
            running.stop.store(true, Ordering::SeqCst);
            running.job.fingerprint.clone()
        }) {
            inner.preempted.insert(fp);
            true
        } else {
            false
        }
    };
    if !had_running {
        return;
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        let still_running = translator
            .inner
            .lock()
            .is_ok_and(|inner| inner.running.is_some());
        if !still_running {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Starts the background translation: a first look shortly after launch, then one every
/// couple of minutes or whenever something asks.
pub fn start<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let (sender, receiver) = mpsc::channel();
    if let Ok(mut wake) = app.state::<TranslatorState>().wake.lock() {
        *wake = Some(sender);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut wait = FIRST_PASS;
        loop {
            match receiver.recv_timeout(wait) {
                Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
            while receiver.try_recv().is_ok() {}
            pass(&app);
            wait = PASS;
        }
    });
}

/// Fast pure-Rust heuristic estimating total PDF pages from `/Pages` tree `/Count <N>` entries.
fn estimate_pdf_page_count(bytes: &[u8]) -> Option<u32> {
    let needle = b"/Count";
    let mut best: Option<u32> = None;
    let mut i = 0usize;
    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let mut j = i + needle.len();
            // Must be a PDF key boundary (whitespace before digits, not `/Counter`).
            if j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\r' | b'\n') {
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\r' | b'\n') {
                    j += 1;
                }
                let start = j;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if j > start {
                    if let Ok(text) = std::str::from_utf8(&bytes[start..j]) {
                        if let Ok(count) = text.parse::<u32>() {
                            if (1..=50_000).contains(&count) {
                                best = Some(best.map_or(count, |prev| prev.max(count)));
                            }
                        }
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    best
}

/// Returns a short reason when `path` is too large for unattended background auto-translation.
fn exceeds_background_auto_limit(path: &Path) -> Option<String> {
    let len = std::fs::metadata(path).ok()?.len();
    if len > BG_AUTO_MAX_BYTES {
        return Some(format!("{} MB", len / (1024 * 1024)));
    }
    let bytes = std::fs::read(path).ok()?;
    let pages = estimate_pdf_page_count(&bytes)?;
    (pages > BG_AUTO_MAX_PAGES).then(|| format!("{pages} pages"))
}

/// One look over every literature folder: decide what this device translates, claim it,
/// and keep the worker going.
fn pass<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(engine) = engine(app) else {
        return;
    };
    let state = app.state::<AppState>();
    let Ok(Some(data)) = state.storage.load() else {
        return;
    };
    let Ok(me) = crate::collaboration::device(&state).map(|d| d.client_id) else {
        return;
    };
    let library = app.state::<LibraryState>().service.clone();
    let translator = app.state::<TranslatorState>();
    let (wanted, running, paused) = {
        let Ok(mut inner) = translator.inner.lock() else {
            return;
        };
        if inner
            .paused_until
            .is_some_and(|until| until <= Instant::now())
        {
            inner.paused_until = None;
            inner.pause_reason = None;
        }
        (
            inner.wanted.clone(),
            inner.running.as_ref().map(|r| r.job.target.clone()),
            inner.paused_until.is_some(),
        )
    };
    let mut local = load_local(app);
    let mut remembered = false;
    // Papers that failed with an earlier engine (perhaps a broken one) are tried again.
    if local.engine != engine.stamp {
        local.engine = engine.stamp.clone();
        local.failures.clear();
        remembered = true;
    }
    // Auto-translation policy:
    // - "open": only translate papers the user explicitly opened.
    // - "new" (default): translate opened papers + newly imported papers (skip pre-existing old PDFs).
    // - "all": translate opened + newly imported + pre-existing old PDFs.
    let auto_mode = data["settings"]["translationAutoMode"]
        .as_str()
        .unwrap_or("new");
    let mut first: Vec<Job> = Vec::new();
    let mut arrived: Vec<Job> = Vec::new();
    let mut older: Vec<Job> = Vec::new();
    let mut finished: Vec<String> = Vec::new();
    let mut claims: Vec<(PathBuf, BTreeMap<String, String>)> = Vec::new();
    struct ProjectScan {
        id: String,
        folder: PathBuf,
        pdfs: Vec<(PathBuf, String)>,
    }
    let mut project_scans: Vec<ProjectScan> = Vec::new();
    let mut existing_by_fp: HashMap<String, PathBuf> = HashMap::new();
    let at = now();
    for project in data["projects"].as_array().into_iter().flatten() {
        let Some(id) = project["id"].as_str() else {
            continue;
        };
        let Ok(Some((folder, pdfs))) = library.translation_candidates(id) else {
            continue;
        };
        // Collect finished translations across every readable project for instant cross-project reuse.
        for (_, fingerprint) in &pdfs {
            let target = folder.join(format!("{fingerprint}.pdf"));
            if target.is_file() {
                existing_by_fp.entry(fingerprint.clone()).or_insert(target);
            }
        }
        if crate::collaboration::permissions::require_write(&state.storage, id, "library").is_err()
        {
            continue;
        }
        project_scans.push(ProjectScan {
            id: id.to_string(),
            folder,
            pdfs,
        });
    }
    for ProjectScan { id, folder, pdfs } in project_scans {
        let known = local.known.entry(id.clone()).or_insert_with(|| {
            remembered = true;
            pdfs.iter().map(|(_, fp)| fp.clone()).collect()
        });
        let others = claims_of(&folder);
        let mut ours = BTreeMap::new();
        for (source, fingerprint) in pdfs {
            let target = folder.join(format!("{fingerprint}.pdf"));
            if target.is_file() {
                finished.push(fingerprint);
                continue;
            }
            // Cross-project reuse: if another project already translated the identical PDF, copy atomically.
            if let Some(donor) = existing_by_fp.get(&fingerprint) {
                if copy_atomic(donor, &target).is_ok() {
                    finished.push(fingerprint);
                    continue;
                }
            }
            let wanted_rank = wanted.iter().position(|fp| fp == &fingerprint);
            let wanted = wanted_rank.is_some();
            let is_known = known.contains(&fingerprint);
            if !wanted {
                let allowed_bg = match auto_mode {
                    "open" => false,
                    "all" => true,
                    _ => !is_known,
                };
                if !allowed_bg {
                    continue;
                }
                if local.failures.get(&fingerprint).copied().unwrap_or(0) >= ATTEMPTS {
                    continue;
                }
                if exceeds_background_auto_limit(&source).is_some() {
                    continue;
                }
                let seen = translator
                    .inner
                    .lock()
                    .map(|mut inner| {
                        *inner
                            .first_seen
                            .entry(fingerprint.clone())
                            .or_insert_with(Instant::now)
                    })
                    .unwrap_or_else(|_| Instant::now());
                if seen.elapsed() < SETTLE {
                    continue;
                }
            }
            if taken(&others, &me, &fingerprint, at, wanted) {
                continue;
            }
            let job = Job {
                project: id.clone(),
                fingerprint: fingerprint.clone(),
                source,
                target,
            };
            let mark = if running.as_ref() == Some(&job.target) {
                "running"
            } else {
                "queued"
            };
            ours.insert(fingerprint, mark.to_string());
            if wanted {
                first.push(job);
            } else if is_known {
                older.push(job);
            } else {
                arrived.push(job);
            }
        }
        claims.push((folder, ours));
    }
    if remembered {
        save_local(app, &local);
    }
    let start_worker = {
        let Ok(mut inner) = translator.inner.lock() else {
            return;
        };
        for fingerprint in &finished {
            inner.remove_wanted(fingerprint);
            inner.first_seen.remove(fingerprint);
        }
        // A paused device stops renewing its claims, so another one can take over.
        if !paused {
            for (folder, papers) in claims {
                let due = inner.written.get(&folder).is_none_or(|(last, when)| {
                    *last != papers || at.saturating_sub(*when) >= HEARTBEAT
                });
                if due
                    && write_claims(
                        &folder,
                        &Claims {
                            device: me.clone(),
                            at,
                            papers: papers.clone(),
                        },
                    )
                    .is_ok()
                {
                    inner.written.insert(folder, (papers, at));
                }
            }
        }
        first.sort_by_key(|job| {
            inner
                .wanted
                .iter()
                .position(|fp| fp == &job.fingerprint)
                .unwrap_or(usize::MAX)
        });
        inner.queue = first
            .into_iter()
            .chain(arrived)
            .chain(older)
            .filter(|job| running.as_ref() != Some(&job.target))
            .collect();
        let start = !paused && !inner.worker && !inner.queue.is_empty();
        if start {
            inner.worker = true;
        }
        start
    };
    if start_worker {
        let handle = app.clone();
        std::thread::spawn(move || work(handle));
    }
}

/// Translates claimed papers one after another until the queue is empty or the model
/// needs a rest.
fn work<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    loop {
        let next = {
            let state = app.state::<TranslatorState>();
            let Ok(mut inner) = state.inner.lock() else {
                return;
            };
            let job = if inner.paused_until.is_some() {
                None
            } else {
                inner.queue.pop_front()
            };
            match job {
                Some(job) => {
                    let stop = Arc::new(AtomicBool::new(false));
                    inner.running = Some(RunningJob {
                        job: job.clone(),
                        progress: 0.0,
                        stage: None,
                        preview: None,
                        stop: stop.clone(),
                    });
                    Some((job, stop))
                }
                None => {
                    inner.worker = false;
                    inner.running = None;
                    None
                }
            }
        };
        let Some((job, stop)) = next else {
            return;
        };
        // Claims synced since the pass; the paper may have been translated meanwhile too.
        let me = crate::collaboration::device(&app.state::<AppState>())
            .map(|d| d.client_id)
            .unwrap_or_default();
        let wanted = app
            .state::<TranslatorState>()
            .inner
            .lock()
            .is_ok_and(|inner| inner.is_wanted(&job.fingerprint));
        let skip = job.target.is_file()
            || job.target.parent().is_some_and(|folder| {
                taken(&claims_of(folder), &me, &job.fingerprint, now(), wanted)
            });
        if !skip {
            // Mark the claim as running before the work starts.
            wake(&app);
            let preview_pages = if wanted { 3 } else { 0 };
            let outcome = match model(&app) {
                Ok(model) => translate(&app, &job, &model, &stop, preview_pages),
                Err(message) => {
                    log(&base(&app), &format!("model: {message}"));
                    Err(Failure::Model(message))
                }
            };
            settle(&app, &job, outcome);
        }
        if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
            inner.running = None;
        }
        wake(&app);
    }
}

fn settle<R: tauri::Runtime>(app: &tauri::AppHandle<R>, job: &Job, outcome: Result<(), Failure>) {
    let translator = app.state::<TranslatorState>();
    let base_dir = base(app);
    let _ = std::fs::remove_file(preview_path(&base_dir, &job.fingerprint));
    let set_aside = replaced(&base_dir, &job.fingerprint);
    match outcome {
        Ok(()) => {
            let _ = std::fs::remove_file(&set_aside);
            if let Ok(mut inner) = translator.inner.lock() {
                inner.remove_wanted(&job.fingerprint);
            }
            notify(app, job, Status::new("done", 100.0));
        }
        Err(Failure::Model(message)) => {
            // Too many requests passes within a minute or two; the daily limit waits for midnight.
            let pause = pause_for(&message, chrono::Utc::now());
            if let Ok(mut inner) = translator.inner.lock() {
                inner.paused_until = Some(Instant::now() + pause.rest);
                inner.pause_reason = Some(pause.clone());
                inner.queue.push_front(job.clone());
            }
            notify(app, job, Status::paused(&pause, pause.rest));
        }
        Err(Failure::Paper) => {
            let mut local = load_local(app);
            let failures = local.failures.entry(job.fingerprint.clone()).or_default();
            *failures += 1;
            let given_up = *failures >= ATTEMPTS;
            save_local(app, &local);
            if let Ok(mut inner) = translator.inner.lock() {
                inner.remove_wanted(&job.fingerprint);
            }
            // Asked to translate again and it cannot be: the earlier translation comes back.
            if set_aside.is_file()
                && !job.target.is_file()
                && move_file(&set_aside, &job.target).is_ok()
            {
                notify(app, job, Status::new("done", 100.0));
                return;
            }
            let status = if given_up {
                Status::failed()
            } else {
                Status::new("waiting", 0.0)
            };
            notify(app, job, status);
        }
        Err(Failure::Stopped) => {
            let was_preempted = translator
                .inner
                .lock()
                .map(|mut inner| {
                    let hit = inner.preempted.remove(&job.fingerprint);
                    if hit
                        && !job.target.is_file()
                        && !inner.queue.iter().any(|q| q.target == job.target)
                    {
                        inner.queue.push_back(job.clone());
                    }
                    hit
                })
                .unwrap_or(false);
            if was_preempted {
                notify(app, job, Status::new("waiting", 0.0));
            }
        }
    }
}

fn translate<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    job: &Job,
    model: &Model,
    stop: &AtomicBool,
    preview_pages: u32,
) -> Result<(), Failure> {
    let base = base(app);
    let engine = engine(app).ok_or_else(|| Failure::Model("翻译组件缺失。".into()))?;
    let copies = base.join("engine");
    let dir =
        runnable(&engine.dir, &engine.executable, &engine.stamp, &copies).map_err(|message| {
            log(&base, &format!("engine: {message}"));
            Failure::Model(message)
        })?;
    notify(app, job, Status::new("translating", 0.0));
    let mut active_model = model.clone();
    let emit_progress = |value, stage| notify(app, job, Status::translating(value, stage));
    let emit_preview = |pages, total| {
        notify(
            app,
            job,
            Status::translating_with_preview(35.0, None, Some((pages, total))),
        )
    };
    let mut result = run_engine(
        &dir.join(&engine.executable),
        &dir.join("assets"),
        &base,
        job,
        &active_model,
        stop,
        preview_pages,
        emit_progress,
        emit_preview,
    );
    if stop.load(Ordering::SeqCst) {
        return Err(Failure::Stopped);
    }
    // If a saved official model id was retired or removed from the user's plan, query
    // `/v1/models` once and retry seamlessly with an active official model if one exists.
    if let Err(ref err) = result {
        if active_model.official && model_unavailable(&err.message) {
            match tauri::async_runtime::block_on(crate::ai::resolve_official_fallback(
                &active_model.endpoint,
                &active_model.api_key,
                Some(&active_model.model),
                true,
            )) {
                Ok(Some(replacement)) => {
                    log(
                        &base,
                        &format!(
                            "official model '{}' unavailable; falling back to '{replacement}'",
                            active_model.model
                        ),
                    );
                    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
                        inner.official_fallback = Some(replacement.clone());
                    }
                    active_model.model = replacement;
                    result = run_engine(
                        &dir.join(&engine.executable),
                        &dir.join("assets"),
                        &base,
                        job,
                        &active_model,
                        stop,
                        preview_pages,
                        emit_progress,
                        emit_preview,
                    );
                    if stop.load(Ordering::SeqCst) {
                        return Err(Failure::Stopped);
                    }
                }
                Ok(None) => {
                    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
                        inner.official_fallback = None;
                    }
                    result = Err(RunError::classified(
                        "model_not_found: 官方模型暂未开放或已下架，请在“设置 → 翻译”更换翻译模型。",
                        Some("model".into()),
                    ));
                }
                Err(reason) => {
                    log(&base, &format!("official fallback lookup failed: {reason}"));
                }
            }
        }
    }
    result.map_err(|err| {
        let shown = if active_model.api_key.is_empty() {
            err.message.clone()
        } else {
            err.message.replace(&active_model.api_key, "[key]")
        };
        log(&base, &format!("{}: {shown}", job.fingerprint));
        if err.message.contains("401") && active_model.official {
            if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
                inner.stale_token = Some(active_model.api_key.clone());
            }
        }
        let is_model = match err.kind.as_deref() {
            Some("model") => true,
            Some("paper") => false,
            _ => model_trouble(&err.message),
        };
        if is_model {
            Failure::Model(err.message)
        } else {
            Failure::Paper
        }
    })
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
        .as_ref()
        .filter(|r| r.job.fingerprint == fingerprint)
    {
        return Status::translating_with_preview(
            running.progress,
            running.stage.clone(),
            running.preview,
        );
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
            ahead: Some(index + usize::from(inner.running.is_some())),
            ..Status::new("waiting", 0.0)
        },
        None if failures >= ATTEMPTS => Status::failed(),
        // Not in the queue yet, or another device is translating it.
        None => Status::new("waiting", 0.0),
    }
}

/// Where a local first-pages preview PDF is stored (strictly outside synced `.scientify/translations`).
pub(super) fn preview_path(base: &Path, fingerprint: &str) -> PathBuf {
    base.join("previews").join(format!("{fingerprint}.pdf"))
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
        };
        let state = TranslatorState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.running = Some(RunningJob {
                job: job("a"),
                progress: 40.0,
                stage: None,
                preview: None,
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
            &AtomicBool::new(false),
            3,
            |value, stage| println!("progress {value:.0} {:?}", stage),
            |pages, total| println!("preview ready: {pages}/{total}"),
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
        let mut prev = EventReader::default();
        std::fs::write(
            &log,
            "{\"type\": \"preview\", \"path\": \"C:/w/preview.pdf\", \"pages\": 3, \"total_pages\": 10}\n",
        )
        .unwrap();
        prev.poll(&log);
        assert_eq!(
            prev.preview,
            Some(PreviewEvent {
                path: "C:/w/preview.pdf".into(),
                pages: 3,
                total_pages: 10,
            })
        );
    }

    #[test]
    fn prioritizing_wanted_paper_promotes_it_and_preempts_background_job() {
        let mut inner = Inner::default();
        let make = |fp: &str| Job {
            project: "p".into(),
            fingerprint: fp.into(),
            source: PathBuf::from(format!("{fp}.pdf")),
            target: PathBuf::from(format!("{fp}.out.pdf")),
        };
        let bg_stop = Arc::new(AtomicBool::new(false));
        inner.running = Some(RunningJob {
            job: make("bg"),
            progress: 25.0,
            stage: None,
            preview: None,
            stop: bg_stop.clone(),
        });
        inner.queue.push_back(make("a"));
        inner.queue.push_back(make("b"));
        inner.queue.push_back(make("c"));
        assert!(inner.prioritize_wanted("c".into()));
        assert!(bg_stop.load(Ordering::SeqCst));
        assert!(inner.preempted.contains("bg"));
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
        assert!(!inner.prioritize_wanted("urgent".into()));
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
