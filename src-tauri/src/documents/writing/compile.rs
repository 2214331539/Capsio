//! Compiling a manuscript: latexmk or Tectonic, step by step, cancellable, within a deadline.

use super::*;

pub(super) fn jobs() -> &'static Mutex<HashMap<PathBuf, Arc<AtomicBool>>> {
    static JOBS: OnceLock<Mutex<HashMap<PathBuf, Arc<AtomicBool>>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
}

pub(super) enum Step {
    Done(ExitStatus, String),
    Cancelled,
}

/// Keeps the last `OUTPUT_LIMIT` bytes of a stream.
pub(super) fn tail_reader(
    mut stream: impl Read + Send + 'static,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut buffer = [0u8; 8192];
        while let Ok(count) = stream.read(&mut buffer) {
            if count == 0 {
                break;
            }
            kept.extend_from_slice(&buffer[..count]);
            if kept.len() > OUTPUT_LIMIT * 2 {
                kept.drain(..kept.len() - OUTPUT_LIMIT);
            }
        }
        if kept.len() > OUTPUT_LIMIT {
            kept.drain(..kept.len() - OUTPUT_LIMIT);
        }
        kept
    })
}

/// Runs one tool in its own process tree, which is ended on cancel or timeout.
pub(super) fn run_step(
    mut command: Command,
    cancel: &AtomicBool,
    deadline: Instant,
) -> Result<Step, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::experiments::runner::job::CREATION_FLAGS);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动 TeX 程序：{e}"))?;
    #[cfg(windows)]
    let job = match crate::experiments::runner::job::Job::attach(&child) {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    #[cfg(unix)]
    let mut group = crate::platform::unix_process::Group::new(child.id());
    let stdout = tail_reader(child.stdout.take().ok_or("无法读取输出。")?);
    let stderr = tail_reader(child.stderr.take().ok_or("无法读取输出。")?);
    #[allow(unused_mut)]
    let mut stop = |child: &mut std::process::Child| {
        #[cfg(windows)]
        let _ = job.terminate();
        #[cfg(unix)]
        group.stop();
        let _ = child.kill();
        let _ = child.wait();
    };
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if cancel.load(Ordering::SeqCst) {
            stop(&mut child);
            return Ok(Step::Cancelled);
        }
        if Instant::now() > deadline {
            stop(&mut child);
            return Err("编译超过 15 分钟，已停止。".into());
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    let mut output = stdout.join().unwrap_or_default();
    output.extend(stderr.join().unwrap_or_default());
    Ok(Step::Done(
        status,
        String::from_utf8_lossy(&output).into_owned(),
    ))
}

pub(super) fn latexmk_args(
    m: &Manuscript,
    compiler: &str,
    draft: bool,
    stop: bool,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        match compiler {
            "xelatex" => "-xelatex",
            "lualatex" => "-lualatex",
            _ => "-pdf",
        }
        .into(),
        "-interaction=nonstopmode".into(),
        "-file-line-error".into(),
        "-synctex=1".into(),
        if stop { "-halt-on-error" } else { "-f" }.into(),
    ];
    let mut outdir = OsString::from("-outdir=");
    outdir.push(&m.cache);
    args.push(outdir);
    if draft {
        args.push(r"-usepretex=\PassOptionsToPackage{draft}{graphicx}".into());
    }
    args.push(m.main.clone().into_os_string());
    args
}

/// The packages stored in the persistent runtimes dir or compiled into the installer by `scripts/prepare-tectonic.mjs`.
pub(super) fn seed_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("tectonic-cache"));
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("release-resources")
        .join("tectonic-cache");
    crate::platform::runtimes::resolve_dir(
        crate::platform::runtimes::RuntimeId::TectonicCache,
        bundled.as_deref(),
        Some(development.as_path()),
    )
}

/// Copies the bundled packages into the engine's cache once (again when an update ships
/// different ones), so common documents compile offline from the first run. Files already in
/// the cache are kept; the marker is written last, so an interrupted copy is redone.
pub(super) fn seed_cache(seed: &Path, cache: &Path) -> std::io::Result<()> {
    fn copy_missing(from: &Path, to: &Path, top: bool) -> std::io::Result<()> {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            let target = to.join(entry.file_name());
            let kind = entry.file_type()?;
            if kind.is_dir() {
                copy_missing(&entry.path(), &target, false)?;
            } else if kind.is_file()
                && !(top && entry.file_name() == "seed.json")
                && !target.exists()
            {
                std::fs::copy(entry.path(), &target)?;
            }
        }
        Ok(())
    }
    let record = std::fs::read_to_string(seed.join("seed.json"))?;
    let complete = serde_json::from_str::<serde_json::Value>(&record)
        .is_ok_and(|value| value["complete"] == serde_json::Value::Bool(true));
    let marker = cache.join("capsio-seed.json");
    if !complete || std::fs::read_to_string(&marker).ok().as_deref() == Some(record.as_str()) {
        return Ok(());
    }
    copy_missing(seed, cache, true)?;
    std::fs::write(marker, record)
}

/// Whether the engine failed because it could not reach its package server.
pub(super) fn offline(output: &str) -> bool {
    let text = output.to_lowercase();
    [
        "error sending request",
        "dns error",
        "failed to lookup address",
        "could not resolve",
        "connection refused",
        "connection reset",
        "operation timed out",
        "network is unreachable",
        "no such host is known",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

pub(super) fn tectonic_args(m: &Manuscript) -> Vec<OsString> {
    vec![
        "-X".into(),
        "compile".into(),
        m.main.clone().into_os_string(),
        "--outdir".into(),
        m.cache.clone().into_os_string(),
        "--synctex".into(),
        "--keep-logs".into(),
        "--keep-intermediates".into(),
        "--untrusted".into(),
    ]
}

/// Without latexmk: engine, then BibTeX or Biber when the document asks for it, then twice more.
pub(super) fn compile_by_hand(
    m: &Manuscript,
    bin: &Path,
    compiler: &str,
    stop: bool,
    cancel: &AtomicBool,
    deadline: Instant,
) -> Result<(Option<ExitStatus>, String), String> {
    let mut output = String::new();
    let engine = |output: &mut String| -> Result<Option<ExitStatus>, String> {
        let mut command = Command::new(bin.join(exe(compiler)));
        command
            .current_dir(&m.dir)
            .arg("-interaction=nonstopmode")
            .arg("-file-line-error")
            .arg("-synctex=1");
        if stop {
            command.arg("-halt-on-error");
        }
        let mut outdir = OsString::from("-output-directory=");
        outdir.push(&m.cache);
        command.arg(outdir).arg(&m.main);
        match run_step(command, cancel, deadline)? {
            Step::Done(status, text) => {
                output.push_str(&text);
                Ok(Some(status))
            }
            Step::Cancelled => Ok(None),
        }
    };
    let Some(first) = engine(&mut output)? else {
        return Ok((None, output));
    };
    if stop && !first.success() {
        return Ok((Some(first), output));
    }
    let aux = std::fs::read_to_string(m.cache.join(format!("{}.aux", m.stem))).unwrap_or_default();
    let mut separator = OsString::from(&m.dir);
    separator.push(if cfg!(windows) { ";" } else { ":" });
    let bibliography = if m.cache.join(format!("{}.bcf", m.stem)).is_file() {
        let mut command = Command::new(bin.join(exe("biber")));
        command
            .current_dir(&m.cache)
            .arg("--input-directory")
            .arg(&m.dir)
            .arg(&m.stem);
        Some(command)
    } else if aux.contains("\\bibdata") {
        let mut command = Command::new(bin.join(exe("bibtex")));
        command
            .current_dir(&m.cache)
            .env("BIBINPUTS", &separator)
            .env("BSTINPUTS", &separator)
            .arg(&m.stem);
        Some(command)
    } else {
        None
    };
    if let Some(command) = bibliography {
        match run_step(command, cancel, deadline)? {
            Step::Done(_, text) => output.push_str(&text),
            Step::Cancelled => return Ok((None, output)),
        }
        if engine(&mut output)?.is_none() {
            return Ok((None, output));
        }
    }
    // The last pass settles cross-references; its status is the result.
    let last = engine(&mut output)?;
    Ok((last, output))
}

pub(super) fn read_capped(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut file = std::fs::File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    if length > limit {
        use std::io::{Seek, SeekFrom};
        file.seek(SeekFrom::Start(length - limit)).ok()?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

pub(super) fn auto_engine() -> String {
    "auto".into()
}

pub(super) enum Engine<'a> {
    Local(&'a LocalTex),
    Bundled(PathBuf),
}

/// The computer's TeX Live or MiKTeX when asked for or when it has the compiler, otherwise
/// the bundled Tectonic, so a fresh installation compiles without any setup.
pub(super) fn choose_engine<'a>(
    choice: &str,
    compiler: &str,
    local: Option<&'a LocalTex>,
    bundled: Option<PathBuf>,
) -> Result<Engine<'a>, String> {
    let missing = || "没有找到内置引擎，请重新安装 Capsio。".to_string();
    match (choice, local) {
        ("local", None) => Err("没有找到本机 TeX，请在编译设置里改用内置引擎。".into()),
        ("local", Some(tex)) if !tex.engines.iter().any(|e| e == compiler) => Err(format!(
            "本机的 {} 没有 {compiler}，请换一个编译器。",
            tex.distribution
        )),
        ("local", Some(tex)) => Ok(Engine::Local(tex)),
        ("builtin", _) => bundled.map(Engine::Bundled).ok_or_else(missing),
        (_, Some(tex)) if tex.engines.iter().any(|e| e == compiler) => Ok(Engine::Local(tex)),
        _ => bundled.map(Engine::Bundled).ok_or_else(missing),
    }
}
