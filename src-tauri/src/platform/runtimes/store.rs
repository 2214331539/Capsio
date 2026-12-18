//! Local runtime directory inspection, version resolution, migration, and atomic swaps.

use super::{runtimes_root, InstalledStamp, RuntimeId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    cmp::Ordering,
    fs,
    path::{Component, Path, PathBuf},
};
use tauri::Manager;
use uuid::Uuid;

const META_FILE: &str = ".capsio-runtime.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeMeta {
    id: String,
    stamp: String,
    version: String,
    source: String,
    installed_at: String,
}

fn safe_relative_path(raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw);
    if raw.is_empty() || path.is_absolute() {
        return None;
    }
    if path.components().all(|c| matches!(c, Component::Normal(_))) {
        Some(path.to_path_buf())
    } else {
        None
    }
}

fn read_meta(dir: &Path) -> Option<RuntimeMeta> {
    let bytes = fs::read(dir.join(META_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Validates that `dir` holds a runnable copy of `id` and extracts its version stamp.
pub fn inspect_dir(id: RuntimeId, dir: &Path) -> Option<InstalledStamp> {
    if !dir.is_dir() {
        return None;
    }
    let meta = read_meta(dir);
    let source_tag = meta.as_ref().map(|m| m.source.clone());
    match id {
        RuntimeId::Codex => {
            let manifest: Value =
                serde_json::from_slice(&fs::read(dir.join("codex-package.json")).ok()?).ok()?;
            let version = manifest["version"].as_str()?.trim().to_string();
            let entry = manifest["entrypoint"]
                .as_str()
                .and_then(safe_relative_path)
                .unwrap_or_else(|| {
                    PathBuf::from("bin").join(format!("codex{}", std::env::consts::EXE_SUFFIX))
                });
            if !dir.join(entry).is_file() {
                return None;
            }
            Some(InstalledStamp {
                stamp: version.clone(),
                version,
                source_tag,
            })
        }
        RuntimeId::Babeldoc => {
            let manifest: Value =
                serde_json::from_slice(&fs::read(dir.join("capsio-babeldoc.json")).ok()?).ok()?;
            let relative = safe_relative_path(manifest["executable"].as_str()?)?;
            if !dir.join(relative).is_file() {
                return None;
            }
            let stamp = manifest["stamp"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_string();
            if stamp.is_empty() {
                return None;
            }
            let babeldoc_ver = manifest["packages"]
                .as_array()
                .and_then(|arr| {
                    arr.iter().find_map(|item| {
                        item.as_str()
                            .and_then(|s| s.strip_prefix("babeldoc=="))
                            .map(str::to_string)
                    })
                })
                .unwrap_or_else(|| stamp.chars().take(8).collect());
            let version = match manifest["python"].as_str() {
                Some(py) if !py.is_empty() => format!("{babeldoc_ver} (Python {py})"),
                _ => babeldoc_ver,
            };
            Some(InstalledStamp {
                stamp,
                version,
                source_tag,
            })
        }
        RuntimeId::Yita => {
            quick_translate_executable(dir)?;
            let stamp = fs::read_to_string(dir.join("capsio-source.sha256"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| meta.as_ref().map(|m| m.stamp.clone()))
                .unwrap_or_else(|| "bundled".to_string());
            let version = meta
                .as_ref()
                .map(|m| m.version.clone())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| stamp.chars().take(10).collect());
            Some(InstalledStamp {
                stamp,
                version,
                source_tag,
            })
        }
        RuntimeId::TectonicCache => {
            let record: Value =
                serde_json::from_slice(&fs::read(dir.join("seed.json")).ok()?).ok()?;
            if record["complete"] != Value::Bool(true) {
                return None;
            }
            let stamp = record["key"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| "seeded".to_string());
            let version = record["version"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| stamp.chars().take(8).collect());
            Some(InstalledStamp {
                stamp,
                version,
                source_tag,
            })
        }
    }
}

/// Simple dotted-semver comparison for Codex versions (`0.177.4 > 0.158.0`).
pub(super) fn compare_semver(a: &str, b: &str) -> Ordering {
    let parse = |raw: &str| -> (Vec<u64>, String) {
        let trimmed = raw.trim().trim_start_matches('v');
        let (core, pre) = trimmed
            .split_once('-')
            .map_or((trimmed, ""), |(c, p)| (c, p));
        let nums = core
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect();
        (nums, pre.to_string())
    };
    let (ax, apre) = parse(a);
    let (bx, bpre) = parse(b);
    let len = ax.len().max(bx.len());
    for idx in 0..len {
        let av = ax.get(idx).copied().unwrap_or(0);
        let bv = bx.get(idx).copied().unwrap_or(0);
        match av.cmp(&bv) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    match (apre.is_empty(), bpre.is_empty()) {
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        _ => apre.cmp(&bpre),
    }
}

/// Resolves the best active directory for `id` across managed persistent storage,
/// bundled app resources, and development `release-resources`.
pub fn resolve_with_source(
    id: RuntimeId,
    bundled: Option<&Path>,
    dev: Option<&Path>,
) -> Option<(PathBuf, &'static str, InstalledStamp)> {
    resolve_with_root(id, runtimes_root().as_deref(), bundled, dev)
}

pub fn resolve_dir(id: RuntimeId, bundled: Option<&Path>, dev: Option<&Path>) -> Option<PathBuf> {
    resolve_with_source(id, bundled, dev).map(|(dir, _, _)| dir)
}

pub(super) fn resolve_with_root(
    id: RuntimeId,
    managed_root: Option<&Path>,
    bundled: Option<&Path>,
    dev: Option<&Path>,
) -> Option<(PathBuf, &'static str, InstalledStamp)> {
    let managed_path = managed_root.map(|root| root.join(id.as_str()));
    let managed = managed_path
        .as_ref()
        .and_then(|dir| inspect_dir(id, dir).map(|stamp| (dir.clone(), stamp)));
    let bundled =
        bundled.and_then(|dir| inspect_dir(id, dir).map(|stamp| (dir.to_path_buf(), stamp)));

    match (managed, bundled) {
        (Some((m_dir, m_stamp)), Some((b_dir, b_stamp))) => {
            if m_stamp.stamp == b_stamp.stamp {
                return Some((m_dir, "managed", m_stamp));
            }
            if id == RuntimeId::Codex {
                if compare_semver(&b_stamp.version, &m_stamp.version) == Ordering::Greater {
                    return Some((b_dir, "bundled", b_stamp));
                }
                return Some((m_dir, "managed", m_stamp));
            }
            if m_stamp.source_tag.as_deref() == Some("remote") {
                return Some((m_dir, "managed", m_stamp));
            }
            Some((b_dir, "bundled", b_stamp))
        }
        (Some((m_dir, m_stamp)), None) => Some((m_dir, "managed", m_stamp)),
        (None, Some((b_dir, b_stamp))) => Some((b_dir, "bundled", b_stamp)),
        (None, None) => {
            dev.and_then(|dir| inspect_dir(id, dir).map(|stamp| (dir.to_path_buf(), "dev", stamp)))
        }
    }
}

pub(super) fn write_meta(
    dir: &Path,
    id: RuntimeId,
    stamp: &InstalledStamp,
    source: &str,
) -> Result<(), String> {
    let meta = RuntimeMeta {
        id: id.as_str().to_string(),
        stamp: stamp.stamp.clone(),
        version: stamp.version.clone(),
        source: source.to_string(),
        installed_at: chrono::Utc::now().to_rfc3339(),
    };
    let bytes = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
    fs::write(dir.join(META_FILE), bytes).map_err(|e| e.to_string())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败：{} ({e})", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("读取目录失败：{} ({e})", src.display()))?
    {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let meta = fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            #[cfg(unix)]
            {
                let target = fs::read_link(&from).map_err(|e| e.to_string())?;
                std::os::unix::fs::symlink(target, &to).map_err(|e| e.to_string())?;
            }
            #[cfg(windows)]
            {
                continue;
            }
        } else if meta.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if meta.is_file() {
            fs::copy(&from, &to).map_err(|e| format!("复制文件失败：{} ({e})", from.display()))?;
        }
    }
    Ok(())
}

/// Atomically swaps `staging` into `target`, rolling back on failure.
pub(super) fn atomic_swap_dir(staging: &Path, target: &Path) -> Result<(), String> {
    let parent = target.parent().ok_or("目标目录无父目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let backup = if target.exists() {
        let old = parent.join(format!(
            ".old-{}-{}",
            target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("runtime"),
            Uuid::new_v4()
        ));
        fs::rename(target, &old).map_err(|e| format!("切换旧组件目录失败：{e}"))?;
        Some(old)
    } else {
        None
    };

    if let Err(err) = fs::rename(staging, target) {
        if let Some(old) = backup {
            let _ = fs::rename(&old, target);
        }
        return Err(format!("启用新组件目录失败：{err}"));
    }

    if let Some(old) = backup {
        let _ = fs::remove_dir_all(&old);
    }
    Ok(())
}

/// Preserves one bundled runtime directory into `managed_root` before an
/// in-app installer overwrites the application directory.
pub(super) fn preserve_one(
    id: RuntimeId,
    bundled_dir: &Path,
    managed_root: &Path,
) -> Result<bool, String> {
    let Some(bundled_stamp) = inspect_dir(id, bundled_dir) else {
        return Ok(false);
    };
    let target = managed_root.join(id.as_str());
    if let Some(existing) = inspect_dir(id, &target) {
        if existing.stamp == bundled_stamp.stamp {
            return Ok(false);
        }
        if id == RuntimeId::Codex
            && compare_semver(&existing.version, &bundled_stamp.version) == Ordering::Greater
        {
            return Ok(false);
        }
        if id != RuntimeId::Codex && existing.source_tag.as_deref() == Some("remote") {
            return Ok(false);
        }
    }
    fs::create_dir_all(managed_root).map_err(|e| e.to_string())?;
    let staging = managed_root.join(format!(".migrate-{}-{}", id.as_str(), Uuid::new_v4()));

    let moved = if cfg!(target_os = "macos") {
        Err(std::io::Error::other("preserve read-only app bundle"))
    } else {
        fs::rename(bundled_dir, &staging)
    };
    if moved.is_err() {
        let _ = fs::remove_dir_all(&staging);
        if let Err(copy_err) = copy_dir_recursive(bundled_dir, &staging) {
            let _ = fs::remove_dir_all(&staging);
            return Err(copy_err);
        }
    }

    if let Err(err) = write_meta(&staging, id, &bundled_stamp, "migrated")
        .and_then(|()| atomic_swap_dir(&staging, &target))
    {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }
    Ok(true)
}

/// Called during `updates_prepare` right after all helper processes have stopped
/// and right before the Tauri installer runs.
pub fn preserve_bundled_runtimes<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(root) = runtimes_root() else {
        return;
    };
    let Ok(resource_dir) = app.path().resource_dir() else {
        return;
    };
    for id in RuntimeId::ALL {
        let Some(bundled) = find_bundled_in(&resource_dir, id) else {
            continue;
        };
        if let Err(err) = preserve_one(id, &bundled, &root) {
            eprintln!("[capsio-runtimes] preserve {} skipped: {err}", id.as_str());
        }
    }
}

pub fn quick_translate_executable(dir: &Path) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["capsio-translate.exe", "Yita.Desktop.exe"]
    } else {
        &["capsio-translate", "Yita.Desktop"]
    };
    names
        .iter()
        .map(|name| dir.join(name))
        .find(|candidate| candidate.is_file())
}

pub fn find_bundled_in(resource_dir: &Path, id: RuntimeId) -> Option<PathBuf> {
    id.bundled_rel_paths()
        .iter()
        .map(|rel| resource_dir.join(rel))
        .find(|dir| dir.is_dir())
}

pub fn bundled_dir_for<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    id: RuntimeId,
) -> Option<PathBuf> {
    let resource_dir = app.path().resource_dir().ok()?;
    find_bundled_in(&resource_dir, id)
        .or_else(|| Some(resource_dir.join(id.bundled_rel_paths()[0])))
}

pub fn dev_dir_for(id: RuntimeId) -> PathBuf {
    let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("release-resources");
    id.dev_rel_paths()
        .iter()
        .map(|rel| base.join(rel))
        .find(|dir| dir.is_dir())
        .unwrap_or_else(|| base.join(id.dev_rel_paths()[0]))
}
