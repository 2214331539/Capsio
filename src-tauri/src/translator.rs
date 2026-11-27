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
use crate::library::{trusted, LibraryState};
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

const RUNNER: &str = include_str!("translator_run.py");
const PROMPT: &str = "你是专业严谨的学术文献翻译引擎，把英文准确、通顺地译为简体中文。严格遵守以下规则：\
1) 作者姓名、机构名、期刊名、图/表编号、文献引用（如 Smith et al., 2015）一律保留英文原文，不要翻译；\
2) 基因/蛋白/通路符号、缩写、物种拉丁学名、计量单位保留原文；\
3) 术语前后保持一致；4) 保留所有公式、占位符、标签不变；5) 只输出译文，不要加任何解释或说明。";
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

/// What the translation pane shows: the translated PDF, progress, or why it is waiting.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `done`, `translating`, `waiting`, `paused` or `failed`.
    state: &'static str,
    /// 0–100 while translating.
    progress: f64,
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
            ahead: None,
            pause: None,
            reason: None,
            resume_in: None,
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

/// Why the model stopped a translation, as the pane says it, and when it tries again.
#[derive(Clone, Debug, PartialEq)]
struct Pause {
    reason: String,
    rest: Duration,
    /// `daily`, `quota`, `plan`, `busy`, `account`, `network` or `other`.
    kind: &'static str,
}

const MINUTE: u64 = 60;

/// How long until a minute past the next midnight in China time, when the official models'
/// daily limit starts again.
fn until_china_midnight(now: chrono::DateTime<chrono::Utc>) -> Duration {
    let china = chrono::FixedOffset::east_opt(8 * 3600).expect("UTC+8");
    let tomorrow = now.with_timezone(&china).date_naive() + chrono::Days::new(1);
    let resume = tomorrow
        .and_hms_opt(0, 1, 0)
        .and_then(|time| time.and_local_timezone(china).single())
        .map(|time| time.with_timezone(&chrono::Utc));
    resume
        .and_then(|at| (at - now).to_std().ok())
        .unwrap_or(Duration::from_secs(60 * MINUTE))
}

/// A model failure as the pane says it. The official service names its refusals (see
/// server/src/billing: daily_limit, quota_exhausted, model_not_in_plan, rate_limited,
/// channel_unavailable); other services are read by status code and wording. The worker keeps
/// the full message in its log.
fn pause_for(message: &str, now: chrono::DateTime<chrono::Utc>) -> Pause {
    let lower = message.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    let pause = |reason: &str, minutes: u64, kind: &'static str| Pause {
        reason: reason.into(),
        rest: Duration::from_secs(minutes * MINUTE),
        kind,
    };
    // The daily limit and other services' quotas answer 429 too, so they come first.
    if has(&["daily_limit", "单日上限"]) {
        Pause {
            reason: "今天的官方模型用量已到单日上限，明天 0 点自动继续".into(),
            rest: until_china_midnight(now),
            kind: "daily",
        }
    } else if has(&["quota_exhausted", "官方模型额度已用完"]) {
        pause(
            "官方模型额度已用完，可以在“账号与订阅”里查看用量",
            30,
            "quota",
        )
    } else if has(&[
        "insufficient_quota",
        "exceeded your current quota",
        "insufficient balance",
        "insufficient_balance",
        "402",
        "余额不足",
        "额度不足",
    ]) {
        pause(
            "模型服务的余额或额度不足，请检查设置里的模型账号",
            30,
            "account",
        )
    } else if has(&["model_not_in_plan"]) {
        pause("当前套餐不能用这个模型，请在设置里换一个模型", 30, "plan")
    } else if has(&["rate_limited", "429", "rate limit", "ratelimit", "太频繁"]) {
        pause("请求太频繁，稍后自动继续", 2, "busy")
    } else if has(&[
        "channel_unavailable",
        "500",
        "502",
        "503",
        "504",
        "overloaded",
    ]) {
        pause("模型服务暂时不可用，稍后自动重试", 10, "busy")
    } else if has(&[
        "401",
        "403",
        "unauthorized",
        "authentication",
        "permissiondenied",
    ]) {
        pause("模型账号无法使用，请检查设置里的模型", 30, "account")
    } else if has(&["timed out", "timeout", "connect", "连接", "网络"]) {
        pause("网络或模型服务暂时连不上，稍后自动重试", 5, "network")
    } else if message
        .chars()
        .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
        && message.chars().count() <= 60
    {
        pause(message.trim_end_matches('。'), 30, "other")
    } else {
        pause("模型暂时不可用，稍后自动重试", 30, "other")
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

#[derive(Default)]
struct Inner {
    queue: VecDeque<Job>,
    running: Option<(Job, f64, Arc<AtomicBool>)>,
    /// Papers someone opened in translation.
    wanted: HashSet<String>,
    first_seen: HashMap<String, Instant>,
    paused_until: Option<Instant>,
    /// Why the work is paused, as the pane says it.
    pause_reason: Option<Pause>,
    /// An official-model token the server turned down; the next one is fetched fresh.
    stale_token: Option<String>,
    worker: bool,
    /// What this device last wrote to each claim file, and when.
    written: HashMap<PathBuf, (BTreeMap<String, String>, u64)>,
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

/// The engine in the installer (or, while developing, in `release-resources`).
fn engine<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<Engine> {
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("babeldoc"));
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("release-resources")
        .join("babeldoc");
    bundled
        .into_iter()
        .chain(std::iter::once(development))
        .find_map(|dir| {
            let stamp: serde_json::Value =
                serde_json::from_slice(&std::fs::read(dir.join("capsio-babeldoc.json")).ok()?)
                    .ok()?;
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
    app.state::<crate::data_location::DataLocation>()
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
    let stale = app
        .state::<TranslatorState>()
        .inner
        .lock()
        .map_err(|e| e.to_string())?
        .stale_token
        .take();
    crate::ai::background_model(app, stale.as_deref(), true)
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

fn claims_of(folder: &Path) -> Vec<Claims> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(CLAIMS))
        .filter(|entry| {
            entry
                .metadata()
                .is_ok_and(|m| m.is_file() && m.len() < 1 << 20)
        })
        .filter_map(|entry| serde_json::from_slice(&std::fs::read(entry.path()).ok()?).ok())
        .collect()
}

/// Whether another device has the paper: it is translating it, or it queued it first in
/// device order. Someone who opened the paper only waits for a translation under way.
fn taken(others: &[Claims], me: &str, fingerprint: &str, at: u64, wanted: bool) -> bool {
    others.iter().any(|claims| {
        claims.device != me
            && at.saturating_sub(claims.at) < LEASE
            && match claims.papers.get(fingerprint).map(String::as_str) {
                Some("running") => true,
                Some(_) => !wanted && claims.device.as_str() < me,
                None => false,
            }
    })
}

fn write_claims(folder: &Path, claims: &Claims) -> Result<(), String> {
    let path = folder.join(format!("{}{CLAIMS}", claims.device));
    if claims.papers.is_empty() {
        return match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
            _ => Ok(()),
        };
    }
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let partial = folder.join(format!("{}.claims.partial", claims.device));
    std::fs::write(
        &partial,
        serde_json::to_vec(claims).map_err(|e| e.to_string())?,
    )
    .and_then(|()| std::fs::rename(&partial, &path))
    .map_err(|e| e.to_string())
}

fn local_path<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> PathBuf {
    base(app).join("state.json")
}
fn load_local<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Local {
    std::fs::read(local_path(app))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}
fn save_local<R: tauri::Runtime>(app: &tauri::AppHandle<R>, local: &Local) {
    let path = local_path(app);
    if let Some(folder) = path.parent() {
        let _ = std::fs::create_dir_all(folder);
    }
    if let Ok(bytes) = serde_json::to_vec(local) {
        let partial = path.with_extension("partial");
        let _ = std::fs::write(&partial, bytes).and_then(|()| std::fs::rename(&partial, &path));
    }
}

/// Looks over the literature folders again soon, for example after a file arrived.
pub(crate) fn wake<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(sender) = app
        .state::<TranslatorState>()
        .wake
        .lock()
        .ok()
        .and_then(|s| s.clone())
    {
        let _ = sender.send(());
    }
}

fn notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, job: &Job, status: Status) {
    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
        if let Some((running, progress, _)) = inner.running.as_mut() {
            if running.fingerprint == job.fingerprint {
                *progress = status.progress;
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
            inner.running.as_ref().map(|(job, _, _)| job.target.clone()),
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
    let mut first: Vec<Job> = Vec::new();
    let mut arrived: Vec<Job> = Vec::new();
    let mut older: Vec<Job> = Vec::new();
    let mut finished: Vec<String> = Vec::new();
    let mut claims: Vec<(PathBuf, BTreeMap<String, String>)> = Vec::new();
    let at = now();
    for project in data["projects"].as_array().into_iter().flatten() {
        let Some(id) = project["id"].as_str() else {
            continue;
        };
        if crate::collaboration::permissions::require_write(&state.storage, id, "library").is_err()
        {
            continue;
        }
        let Ok(Some((folder, pdfs))) = library.translation_candidates(id) else {
            continue;
        };
        let known = local.known.entry(id.to_string()).or_insert_with(|| {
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
            let wanted = wanted.contains(&fingerprint);
            if !wanted {
                if local.failures.get(&fingerprint).copied().unwrap_or(0) >= ATTEMPTS {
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
                project: id.to_string(),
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
            } else if known.contains(&job.fingerprint) {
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
            inner.wanted.remove(fingerprint);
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
                    inner.running = Some((job.clone(), 0.0, stop.clone()));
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
            .is_ok_and(|inner| inner.wanted.contains(&job.fingerprint));
        let skip = job.target.is_file()
            || job.target.parent().is_some_and(|folder| {
                taken(&claims_of(folder), &me, &job.fingerprint, now(), wanted)
            });
        if !skip {
            // Mark the claim as running before the work starts.
            wake(&app);
            let outcome = match model(&app) {
                Ok(model) => translate(&app, &job, &model, &stop),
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
    let set_aside = replaced(&base(app), &job.fingerprint);
    match outcome {
        Ok(()) => {
            let _ = std::fs::remove_file(&set_aside);
            if let Ok(mut inner) = translator.inner.lock() {
                inner.wanted.remove(&job.fingerprint);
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
                inner.wanted.remove(&job.fingerprint);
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
        Err(Failure::Stopped) => {}
    }
}

fn translate<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    job: &Job,
    model: &Model,
    stop: &AtomicBool,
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
    let result = run_engine(
        &dir.join(&engine.executable),
        &dir.join("assets"),
        &base,
        job,
        model,
        stop,
        |value| notify(app, job, Status::new("translating", value)),
    );
    if stop.load(Ordering::SeqCst) {
        return Err(Failure::Stopped);
    }
    result.map_err(|message| {
        let shown = if model.api_key.is_empty() {
            message.clone()
        } else {
            message.replace(&model.api_key, "[key]")
        };
        log(&base, &format!("{}: {shown}", job.fingerprint));
        if message.contains("401") && model.official {
            if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
                inner.stale_token = Some(model.api_key.clone());
            }
        }
        if model_trouble(&message) {
            Failure::Model(message)
        } else {
            Failure::Paper
        }
    })
}

/// Translates `job.source` into `job.target` with the bundled engine, reporting 0–100.
fn run_engine(
    python: &Path,
    assets: &Path,
    base: &Path,
    job: &Job,
    model: &Model,
    stop: &AtomicBool,
    progress: impl Fn(f64),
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
    let path = |p: &Path| crate::local_process::process_path(p).display().to_string();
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
        "8".into(),
        "--pool-max-workers".into(),
        "6".into(),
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
    env.extend(crate::network::environment(false));
    let log = work.join("run.log");
    let last = Mutex::new(-1.0f64);
    let code = crate::local_process::run_logged(python, &args, &work, &env, &log, stop, || {
        if let (Some(value), _) = read_events(&log) {
            let mut seen = last.lock().unwrap();
            if (value - *seen).abs() >= 1.0 {
                *seen = value;
                progress(value);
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

/// Paragraphs the finished run had to leave in the original.
fn untranslated(log: &Path) -> u64 {
    String::from_utf8_lossy(&std::fs::read(log).unwrap_or_default())
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .filter(|event| event["type"] == "done")
        .filter_map(|event| event["untranslated"].as_u64())
        .next_back()
        .unwrap_or(0)
}

/// The JSON lines the runner printed so far: the last progress, and the end.
fn read_events(log: &Path) -> (Option<f64>, Option<Result<String, String>>) {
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
            Some("progress") => progress = event["value"].as_f64(),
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

/// `failures`: how often this device failed on the paper (see `Local`).
fn status(state: &TranslatorState, target: &Path, fingerprint: &str, failures: u32) -> Status {
    if target.is_file() {
        return Status::new("done", 100.0);
    }
    let Ok(inner) = state.inner.lock() else {
        return Status::new("waiting", 0.0);
    };
    if let Some((_, progress, _)) = inner
        .running
        .as_ref()
        .filter(|(job, _, _)| job.fingerprint == fingerprint)
    {
        return Status::new("translating", *progress);
    }
    let queued = inner
        .queue
        .iter()
        .position(|job| job.fingerprint == fingerprint);
    if let (Some(until), true) = (
        inner.paused_until,
        queued.is_some() || inner.wanted.contains(fingerprint),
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

/// `status` for a paper, with this device's failures on it.
fn status_of<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    target: &Path,
    fingerprint: &str,
) -> Status {
    let failures = load_local(app)
        .failures
        .get(fingerprint)
        .copied()
        .unwrap_or(0);
    status(
        &app.state::<TranslatorState>(),
        target,
        fingerprint,
        failures,
    )
}

fn paths<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    project: &str,
    paper: &str,
) -> Result<(PathBuf, PathBuf, String), String> {
    app.state::<LibraryState>()
        .service
        .translation_paths(project, paper)
}

#[tauri::command]
pub async fn translation_status<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    let (_, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    Ok(status_of(&app, &target, &fingerprint))
}

/// Someone opened the paper in translation: translate it next unless it is done or
/// another device is translating it.
#[tauri::command]
pub async fn translation_open<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    let (_, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    let translator = app.state::<TranslatorState>();
    if !target.is_file()
        && crate::collaboration::permissions::require_write(
            &app.state::<AppState>().storage,
            &project_id,
            "library",
        )
        .is_ok()
    {
        let fresh = translator
            .inner
            .lock()
            .map_err(|e| e.to_string())?
            .wanted
            .insert(fingerprint.clone());
        if fresh {
            wake(&app);
        }
    }
    Ok(status_of(&app, &target, &fingerprint))
}

/// Where a translation being redone waits, on this device only, until the new one is done.
fn replaced(base: &Path, fingerprint: &str) -> PathBuf {
    base.join("replaced").join(format!("{fingerprint}.pdf"))
}

fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(folder) = to.parent() {
        std::fs::create_dir_all(folder)?;
    }
    // The translations folder may be on another drive than Capsio's data.
    std::fs::rename(from, to)
        .or_else(|_| std::fs::copy(from, to).and_then(|_| std::fs::remove_file(from)))
}

/// Translate a finished paper again, next, for a translation that left paragraphs in the
/// original. The old one is set aside and comes back if the paper cannot be translated.
#[tauri::command]
pub async fn translation_retranslate<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    crate::collaboration::permissions::require_write(
        &app.state::<AppState>().storage,
        &project_id,
        "library",
    )?;
    let (_, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    if target.is_file() {
        move_file(&target, &replaced(&base(&app), &fingerprint))
            .map_err(|e| format!("无法重新翻译：{e}"))?;
    }
    let mut local = load_local(&app);
    if local.failures.remove(&fingerprint).is_some() {
        save_local(&app, &local);
    }
    let translator = app.state::<TranslatorState>();
    translator
        .inner
        .lock()
        .map_err(|e| e.to_string())?
        .wanted
        .insert(fingerprint.clone());
    wake(&app);
    Ok(status_of(&app, &target, &fingerprint))
}

/// The translated PDF's bytes.
#[tauri::command]
pub async fn translation_pdf<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<tauri::ipc::Response, String> {
    trusted(&view)?;
    let service = app.state::<LibraryState>().service.clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .translation_bytes(&project_id, &paper_id)
            .map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ends a pause now, after the user fixed what stopped it (a model, a network, quota).
#[tauri::command]
pub async fn translation_resume<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<Status, String> {
    trusted(&view)?;
    let (_, target, fingerprint) = paths(&app, &project_id, &paper_id)?;
    if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
        inner.paused_until = None;
        inner.pause_reason = None;
        inner.wanted.insert(fingerprint.clone());
    }
    wake(&app);
    Ok(status_of(&app, &target, &fingerprint))
}

/// Saves a copy of the translated PDF where the user picks. False when they cancel.
#[tauri::command]
pub async fn translation_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
    name: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    trusted(&view)?;
    let (_, target, _) = paths(&app, &project_id, &paper_id)?;
    if !target.is_file() {
        return Err("译文还没有生成。".into());
    }
    let stem: String = name
        .chars()
        .map(|c| {
            if r#"<>:"/\|?*"#.contains(c) || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(120)
        .collect();
    let stem = if stem.is_empty() {
        "译文".into()
    } else {
        stem
    };
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(format!("{stem}.pdf"))
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        std::fs::copy(&target, path).map_err(|e| format!("无法导出译文：{e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Shows the translated PDF in the system file manager.
#[tauri::command]
pub async fn translation_reveal<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    paper_id: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    trusted(&view)?;
    let (_, target, _) = paths(&app, &project_id, &paper_id)?;
    if !target.is_file() {
        return Err("译文还没有生成。".into());
    }
    app.opener()
        .reveal_item_in_dir(target)
        .map_err(|e| e.to_string())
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
            inner.running = Some((job("a"), 40.0, Arc::new(AtomicBool::new(false))));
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
            |value| println!("progress {value:.0}"),
        )
        .unwrap();
        println!(
            "translated in {:?}: {} bytes",
            started.elapsed(),
            std::fs::metadata(&target).unwrap().len()
        );
    }

    #[test]
    fn reads_progress_and_the_end_from_the_runner_log() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("run.log");
        std::fs::write(&log, "rich noise\n{\"type\": \"progress\", \"value\": 12.5, \"stage\": \"x\"}\nmore\n{\"type\": \"progress\", \"value\": 40}\n").unwrap();
        assert_eq!(read_events(&log), (Some(40.0), None));
        std::fs::write(
            &log,
            "{\"type\": \"done\", \"path\": \"C:/w/paper.zh-CN.mono.pdf\"}\n",
        )
        .unwrap();
        assert_eq!(
            read_events(&log).1,
            Some(Ok("C:/w/paper.zh-CN.mono.pdf".into()))
        );
        assert_eq!(untranslated(&log), 0);
        std::fs::write(
            &log,
            "{\"type\": \"progress\", \"value\": 99.0, \"stage\": \"Retry\"}\n{\"type\": \"done\", \"path\": \"C:/w/p.pdf\", \"untranslated\": 3}\n",
        )
        .unwrap();
        assert_eq!(read_events(&log).1, Some(Ok("C:/w/p.pdf".into())));
        assert_eq!(untranslated(&log), 3);
    }
}
