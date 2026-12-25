//! Background translation scheduler, 2-paper concurrent worker pool, and retry/settle lifecycle.

use super::*;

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
pub(super) fn estimate_pdf_page_count(bytes: &[u8]) -> Option<u32> {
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
pub(super) fn exceeds_background_auto_limit(path: &Path) -> Option<String> {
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
    let (wanted, running_targets, paused, existing_ignore_cache) = {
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
        let ignore_set: HashSet<PathBuf> = inner
            .queue
            .iter()
            .filter(|j| j.ignore_cache)
            .map(|j| j.target.clone())
            .collect();
        (
            inner.wanted.clone(),
            inner
                .running
                .iter()
                .map(|r| r.job.target.clone())
                .collect::<HashSet<PathBuf>>(),
            inner.paused_until.is_some(),
            ignore_set,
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
    let target_lang = resolve_target_lang(&data);
    let auto_mode = resolve_auto_mode(&data, &target_lang);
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
                ignore_cache: existing_ignore_cache.contains(&target),
                target_lang: target_lang.clone(),
                target,
            };
            let mark = if running_targets.contains(&job.target) {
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
    let workers_to_spawn = {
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
            .filter(|job| !running_targets.contains(&job.target))
            .collect();
        if paused || inner.queue.is_empty() {
            0
        } else {
            let free = MAX_CONCURRENT_JOBS.saturating_sub(inner.active_workers);
            let count = free.min(inner.queue.len());
            inner.active_workers += count;
            count
        }
    };
    for _ in 0..workers_to_spawn {
        let handle = app.clone();
        std::thread::spawn(move || work(handle));
    }
}

/// Translates claimed papers until the queue is empty or the model needs a rest.
/// Up to `MAX_CONCURRENT_JOBS` workers run concurrently so ONNX layout/typesetting overlaps with LLM I/O.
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
                    inner.running.push(RunningJob {
                        job: job.clone(),
                        progress: 0.0,
                        stage: None,
                        stop: stop.clone(),
                    });
                    let concurrent = inner.running.len().max(1);
                    Some((job, stop, concurrent))
                }
                None => {
                    inner.active_workers = inner.active_workers.saturating_sub(1);
                    None
                }
            }
        };
        let Some((job, stop, concurrent)) = next else {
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
            let outcome = match model(&app) {
                Ok(model) => translate(&app, &job, &model, concurrent, &stop),
                Err(message) => {
                    log(&base(&app), &format!("model: {message}"));
                    Err(Failure::Model(message))
                }
            };
            settle(&app, &job, outcome);
        }
        if let Ok(mut inner) = app.state::<TranslatorState>().inner.lock() {
            inner.running.retain(|r| r.job.target != job.target);
        }
        wake(&app);
    }
}

fn settle<R: tauri::Runtime>(app: &tauri::AppHandle<R>, job: &Job, outcome: Result<(), Failure>) {
    let translator = app.state::<TranslatorState>();
    let base_dir = base(app);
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
    concurrent_jobs: usize,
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
    let mut active_model = model.clone();
    let emit_progress = |value, stage| notify(app, job, Status::translating(value, stage));
    let mut result = run_engine(
        &dir.join(&engine.executable),
        &dir.join("assets"),
        &base,
        job,
        &active_model,
        concurrent_jobs,
        stop,
        emit_progress,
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
                        concurrent_jobs,
                        stop,
                        emit_progress,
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
