//! Python interpreter discovery, inspection, and isolated execution environment helpers.

use crate::platform::local_process;
use capsio_core::storage::Storage;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Interpreter {
    pub executable: String,
    pub version: String,
    pub prefix: String,
    pub manager: String,
}
pub(crate) fn same_environment(a: &str, b: &str) -> bool {
    let normalize = |value: &str| {
        let path = Path::new(value);
        local_process::process_path(&path.canonicalize().unwrap_or_else(|_| path.to_path_buf()))
    };
    let a = normalize(a);
    let b = normalize(b);
    if cfg!(windows) {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    } else {
        a == b
    }
}

pub(crate) fn find_program(name: &str) -> Result<PathBuf, String> {
    let names = if cfg!(windows) {
        vec![format!("{name}.exe"), name.to_owned()]
    } else {
        vec![name.to_owned()]
    };
    for directory in program_directories() {
        if !directory.is_absolute() || directory.to_string_lossy().contains("WindowsApps") {
            continue;
        }
        for name in &names {
            let file = directory.join(name);
            if executable_file(&file) {
                return Ok(file);
            }
        }
    }
    Err(format!("找不到 {name}，请检查安装及 PATH。"))
}
fn executable_file(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file()
            && path
                .metadata()
                .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    path.is_file()
}
fn program_directories() -> Vec<PathBuf> {
    #[allow(unused_mut)]
    let mut paths: Vec<_> =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    #[cfg(target_os = "macos")]
    {
        paths.extend(
            [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
                "/opt/anaconda3/bin",
                "/opt/miniconda3/bin",
                "/opt/homebrew/Caskroom/miniforge/base/bin",
            ]
            .map(PathBuf::from),
        );
        if let Some(home) = dirs::home_dir() {
            paths.extend(
                [
                    "miniforge3/bin",
                    "miniconda3/bin",
                    "anaconda3/bin",
                    "opt/anaconda3/bin",
                ]
                .map(|p| home.join(p)),
            );
        }
    }
    paths
}
pub(super) fn conda_program() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("CONDA_EXE") {
        let path = PathBuf::from(value);
        if path.is_absolute()
            && executable_file(&path)
            && (!cfg!(windows) || path.extension().is_some_and(|e| e == "exe"))
        {
            return Ok(path);
        }
    }
    if let Ok(path) = find_program("conda") {
        return Ok(path);
    }
    for dir in program_directories() {
        if let Some(parent) = dir.parent() {
            let path = parent.join(if cfg!(windows) {
                "Scripts/conda.exe"
            } else {
                "bin/conda"
            });
            if executable_file(&path) {
                return Ok(path);
            }
        }
    }
    Err("未检测到已安装的 Conda，请选择 venv 或已有解释器。".into())
}
pub(super) fn python_at(prefix: &Path) -> PathBuf {
    prefix.join(if cfg!(windows) {
        "Scripts/python.exe"
    } else {
        "bin/python"
    })
}
pub(crate) fn inspect(executable: &str) -> Result<Interpreter, String> {
    let path = Path::new(executable);
    if !path.is_absolute()
        || !path.is_file()
        || executable.len() > 4096
        || executable.contains('\0')
    {
        return Err("Python 解释器必须是可访问的绝对路径。".into());
    }
    let mut command = Command::new(local_process::process_path(path));
    command.args(["-I","-c","import sys,json; print(json.dumps({'executable':sys.executable,'version':'.'.join(map(str,sys.version_info[:3])),'prefix':sys.prefix,'base':sys.base_prefix}))"]);
    let result: Value = serde_json::from_slice(&local_process::capture(
        &mut command,
        Duration::from_secs(12),
    )?)
    .map_err(|e| format!("解释器检测失败：{e}"))?;
    let prefix = result["prefix"].as_str().ok_or("Python 缺少 prefix。")?;
    let manager = if Path::new(prefix).join("conda-meta").is_dir() {
        "conda"
    } else if result["prefix"] != result["base"] {
        "venv"
    } else {
        "system"
    };
    Ok(Interpreter {
        executable: result["executable"]
            .as_str()
            .ok_or("Python 缺少 executable。")?
            .into(),
        version: result["version"]
            .as_str()
            .ok_or("Python 版本无效。")?
            .into(),
        prefix: prefix.into(),
        manager: manager.into(),
    })
}
pub(crate) fn bound(
    _storage: &Storage,
    _root: &Path,
    experiment: &Value,
) -> Result<Option<Interpreter>, String> {
    let Some(binding) = experiment.get("python").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    inspect(
        binding["executable"]
            .as_str()
            .ok_or("已选择的 Python 路径无效，请重新选择。")?,
    )
    .map(Some)
}
pub(crate) fn execution_interpreter(
    storage: &Storage,
    root: &Path,
    binding: Option<&Value>,
    executable: &mut String,
) -> Result<Option<Interpreter>, String> {
    if matches!(executable.as_str(), "python" | "python3" | "python.exe") {
        let interpreter = binding
            .map(|e| bound(storage, root, e))
            .transpose()?
            .flatten()
            .ok_or("请选择此实验的 Python 解释器。")?;
        *executable = interpreter.executable.clone();
        return Ok(Some(interpreter));
    }
    let filename = Path::new(executable)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        filename.as_str(),
        "python" | "python3" | "python.exe" | "python3.exe"
    ) {
        let path = super::resolve_program(root, executable)?;
        let interpreter = inspect(&local_process::process_path(&path).display().to_string())?;
        *executable = interpreter.executable.clone();
        return Ok(Some(interpreter));
    }
    binding
        .map(|e| bound(storage, root, e))
        .transpose()
        .map(Option::flatten)
}
pub(crate) fn environment(
    storage: &Storage,
    interpreter: Option<&Interpreter>,
) -> Result<BTreeMap<String, String>, String> {
    let container = storage.directory().parent().ok_or("数据目录无效。")?;
    let mut env = BTreeMap::new();
    for (key, relative) in [
        ("PIP_CACHE_DIR", "cache/pip"),
        ("UV_CACHE_DIR", "cache/uv"),
        ("CONDA_PKGS_DIRS", "cache/conda"),
        ("TEMP", "tmp"),
        ("TMP", "tmp"),
        ("TMPDIR", "tmp"),
    ] {
        let path = container.join(relative);
        capsio_core::research::reject_links(&path)?;
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        env.insert(
            key.into(),
            local_process::process_path(&path).display().to_string(),
        );
    }
    env.insert("PYTHONUNBUFFERED".into(), "1".into());
    env.insert("PIP_DISABLE_PIP_VERSION_CHECK".into(), "1".into());
    if let Some(info) = interpreter {
        let prefix = Path::new(&info.prefix);
        let mut paths = vec![
            prefix.join(if cfg!(windows) { "Scripts" } else { "bin" }),
            prefix.to_path_buf(),
        ];
        if info.manager == "conda" && cfg!(windows) {
            paths.extend([
                prefix.join("Library/bin"),
                prefix.join("Library/usr/bin"),
                prefix.join("Library/mingw-w64/bin"),
            ]);
        }
        paths.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        let paths = paths
            .iter()
            .map(|p| local_process::process_path(p))
            .collect::<Vec<_>>();
        env.insert(
            "PATH".into(),
            std::env::join_paths(paths)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .into(),
        );
        if info.manager == "venv" {
            env.insert("VIRTUAL_ENV".into(), info.prefix.clone());
        }
        if info.manager == "conda" {
            env.insert("CONDA_PREFIX".into(), info.prefix.clone());
            env.insert("CONDA_DEFAULT_ENV".into(), info.prefix.clone());
        }
    }
    Ok(env)
}
pub(super) fn discover(root: &Path) -> Vec<Interpreter> {
    let mut candidates = BTreeSet::new();
    for folder in [".venv", "venv", ".conda"] {
        let prefix = root.join(folder);
        let path = if prefix.join("conda-meta").exists() && cfg!(windows) {
            prefix.join("python.exe")
        } else {
            python_at(&prefix)
        };
        if path.is_file() {
            candidates.insert(local_process::process_path(&path).display().to_string());
        }
    }
    for name in ["python", "python3"] {
        if let Ok(path) = find_program(name) {
            candidates.insert(path.display().to_string());
        }
    }
    if let Ok(py) = find_program("py") {
        let mut command = Command::new(py);
        command.arg("-0p");
        if let Ok(output) = local_process::capture(&mut command, Duration::from_secs(8)) {
            for line in String::from_utf8_lossy(&output).lines() {
                if let Some(index) = line.find(":\\").and_then(|i| i.checked_sub(1)) {
                    let path = line[index..].trim();
                    if Path::new(path).is_file() {
                        candidates.insert(path.into());
                    }
                }
            }
        }
    }
    if let Ok(conda) = conda_program() {
        let mut command = Command::new(conda);
        command.args(["env", "list", "--json"]);
        if let Ok(output) = local_process::capture(&mut command, Duration::from_secs(12)) {
            if let Ok(data) = serde_json::from_slice::<Value>(&output) {
                for prefix in data["envs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    let path = Path::new(prefix).join(if cfg!(windows) {
                        "python.exe"
                    } else {
                        "bin/python"
                    });
                    if path.is_file() {
                        candidates.insert(path.display().to_string());
                    }
                }
            }
        }
    }
    let mut result = Vec::new();
    let mut seen = BTreeSet::new();
    for candidate in candidates.into_iter().take(32) {
        if let Ok(info) = inspect(&candidate) {
            if seen.insert(info.executable.to_lowercase()) {
                result.push(info);
            }
        }
    }
    result
}
