//! Persistent, versioned runtime manager for Capsio's heavy helper engines
//! (`codex`, `babeldoc`, `yita`, `tectonic-cache`).
//!
//! Storing heavy runtimes in a per-user persistent directory outside the
//! application install folder decouples ~1.67 GB of static assets (including
//! BabelDOC's Python + NumPy environment) from app updates.

mod security;
mod store;

#[cfg(test)]
use store::find_bundled_in;
pub use store::{
    bundled_dir_for, dev_dir_for, inspect_dir, preserve_bundled_runtimes,
    quick_translate_executable, resolve_dir,
};

use futures_util::StreamExt;
use security::{
    extract_tar_gz, is_allowed_download_url, updater_pubkey, verify_manifest_signature,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    collections::HashMap,
    path::{Path, PathBuf},
    time::Duration,
};
use store::{atomic_swap_dir, compare_semver, resolve_with_root, write_meta};
use tauri::{Emitter, Manager};
use tokio::{io::AsyncWriteExt, sync::Mutex};
use uuid::Uuid;

pub const DEFAULT_RUNTIMES_MANIFEST_URL: &str = match option_env!("CAPSIO_RUNTIMES_MANIFEST_URL") {
    Some(url) => url,
    None => "https://capsio-download.oss-cn-hangzhou.aliyuncs.com/capsio/runtimes/manifest.json",
};

const PROGRESS_EVENT: &str = "capsio-runtime-progress";

/// Serializes runtime sync operations so concurrent UI clicks never collide on disk.
#[derive(Default)]
pub struct RuntimeSyncLock(pub Mutex<()>);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimeId {
    Codex,
    Babeldoc,
    Yita,
    TectonicCache,
}

impl RuntimeId {
    pub const ALL: [Self; 4] = [Self::Codex, Self::Babeldoc, Self::Yita, Self::TectonicCache];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Babeldoc => "babeldoc",
            Self::Yita => "yita",
            Self::TectonicCache => "tectonic-cache",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex Agent 引擎",
            Self::Babeldoc => "PDF 全文翻译引擎",
            Self::Yita => "划词快译引擎",
            Self::TectonicCache => "LaTeX 排版宏包",
        }
    }

    /// Optional runtimes (system-wide selection translation) are downloaded on demand
    /// when the user enables the feature instead of shipping in every installer.
    pub const fn is_optional(self) -> bool {
        matches!(self, Self::Yita)
    }

    pub const fn bundled_rel_paths(self) -> &'static [&'static str] {
        match self {
            Self::Codex => &["engines/codex", "codex"],
            Self::Babeldoc => &["engines/pdf-translate", "babeldoc"],
            Self::Yita => &["engines/quick-translate", "yita"],
            Self::TectonicCache => &["engines/latex-cache", "tectonic-cache"],
        }
    }

    pub const fn dev_rel_paths(self) -> &'static [&'static str] {
        match self {
            Self::Codex => &["codex"],
            Self::Babeldoc => &["babeldoc"],
            Self::Yita => &["quick-translate", "yita"],
            Self::TectonicCache => &["tectonic-cache"],
        }
    }

    pub const fn remote_keys(self) -> &'static [&'static str] {
        match self {
            Self::Codex => &["codex"],
            Self::Babeldoc => &["pdf-translate", "babeldoc"],
            Self::Yita => &["quick-translate", "yita"],
            Self::TectonicCache => &["latex-cache", "tectonic-cache"],
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "codex" => Some(Self::Codex),
            "babeldoc" | "pdf-translate" => Some(Self::Babeldoc),
            "yita" | "quick-translate" => Some(Self::Yita),
            "tectonic-cache" | "latex-cache" => Some(Self::TectonicCache),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstalledStamp {
    pub stamp: String,
    pub version: String,
    pub source_tag: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteManifest {
    #[serde(default)]
    targets: HashMap<String, HashMap<String, RemoteArtifact>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteArtifact {
    version: String,
    stamp: String,
    url: String,
    sha256: String,
    #[serde(default)]
    size_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeItemStatus {
    pub id: String,
    pub label: String,
    pub source: String,
    pub installed_version: Option<String>,
    pub installed_stamp: Option<String>,
    pub remote_version: Option<String>,
    pub remote_stamp: Option<String>,
    pub remote_size_bytes: Option<u64>,
    pub update_available: bool,
    pub missing: bool,
    pub optional: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimesReport {
    pub target: String,
    pub manifest_url: String,
    pub runtimes_dir: Option<String>,
    pub remote_checked: bool,
    pub remote_error: Option<String>,
    pub items: Vec<RuntimeItemStatus>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSyncResult {
    pub updated: Vec<String>,
    pub skipped: Vec<String>,
    pub report: RuntimesReport,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeProgressEvent {
    id: String,
    label: String,
    phase: String,
    version: String,
    received: u64,
    total: Option<u64>,
    error: Option<String>,
}

/// Platform key matching Tauri updater and `scripts/publish-runtimes.mjs`.
pub const fn target_key() -> &'static str {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x86_64"
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "darwin-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "darwin-x86_64"
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64")
    )))]
    {
        "linux-x86_64"
    }
}

pub fn manifest_url() -> String {
    std::env::var("CAPSIO_RUNTIMES_MANIFEST_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_RUNTIMES_MANIFEST_URL.to_string())
}

/// Persistent runtime storage root outside the NSIS / `.app` install folder.
pub fn runtimes_root() -> Option<PathBuf> {
    if let Some(override_dir) = std::env::var_os("CAPSIO_RUNTIMES_DIR") {
        let path = PathBuf::from(override_dir);
        if !path.as_os_str().is_empty() {
            return Some(path);
        }
    }
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .or_else(|| std::env::var_os("APPDATA"))
            .map(|base| {
                PathBuf::from(base)
                    .join("com.capsio.desktop")
                    .join("runtimes")
            })
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("com.capsio.desktop")
                .join("runtimes")
        })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share"))
            })
            .map(|base| base.join("com.capsio.desktop").join("runtimes"))
    }
}

fn remote_artifact_for(
    target_map: &HashMap<String, RemoteArtifact>,
    id: RuntimeId,
) -> Option<&RemoteArtifact> {
    id.remote_keys().iter().find_map(|key| target_map.get(*key))
}

async fn fetch_remote_manifest(
    url: &str,
    pubkey: Option<&str>,
    allow_loopback_http: bool,
) -> Result<(RemoteManifest, Option<String>), String> {
    let parsed = is_allowed_download_url(url, None, allow_loopback_http)?;
    let manifest_host = parsed.host_str().map(str::to_string);
    let client = crate::platform::network::shared_client()?;
    let response = client
        .get(parsed)
        .timeout(Duration::from_secs(20))
        .header("cache-control", "no-cache")
        .send()
        .await
        .map_err(|e| format!("拉取组件清单失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("组件清单返回 HTTP {}", response.status().as_u16()));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("读取组件清单失败：{e}"))?;

    if let Some(key) = pubkey {
        let sig_url = format!("{url}.sig");
        let require_sig = std::env::var("CAPSIO_REQUIRE_SIGNED_MANIFEST")
            .ok()
            .as_deref()
            == Some("1");
        match client
            .get(&sig_url)
            .timeout(Duration::from_secs(10))
            .header("cache-control", "no-cache")
            .send()
            .await
        {
            Ok(sig_resp) if sig_resp.status().is_success() => {
                let sig_text = sig_resp
                    .text()
                    .await
                    .map_err(|e| format!("读取组件清单签名失败：{e}"))?;
                verify_manifest_signature(key, &bytes, &sig_text)?;
            }
            Ok(sig_resp) if matches!(sig_resp.status().as_u16(), 403 | 404) => {
                if require_sig {
                    return Err("组件清单缺少数字签名，已拒绝加载。".into());
                }
            }
            Ok(sig_resp) => {
                if require_sig {
                    return Err(format!(
                        "拉取组件清单签名失败（HTTP {}）。",
                        sig_resp.status().as_u16()
                    ));
                }
            }
            Err(err) => {
                if require_sig {
                    return Err(format!("拉取组件清单签名失败：{err}"));
                }
            }
        }
    }

    let manifest = serde_json::from_slice::<RemoteManifest>(&bytes)
        .map_err(|e| format!("解析组件清单失败：{e}"))?;
    Ok((manifest, manifest_host))
}

fn needs_remote_update(
    id: RuntimeId,
    installed: Option<&InstalledStamp>,
    remote: &RemoteArtifact,
) -> bool {
    let Some(local) = installed else {
        return true;
    };
    if local.stamp == remote.stamp {
        return false;
    }
    if id == RuntimeId::Codex {
        return compare_semver(&remote.version, &local.version) == Ordering::Greater;
    }
    true
}

fn build_report<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    remote_target: Option<&HashMap<String, RemoteArtifact>>,
    remote_checked: bool,
    remote_error: Option<String>,
) -> RuntimesReport {
    let root = runtimes_root();
    let items = RuntimeId::ALL
        .into_iter()
        .map(|id| {
            let bundled = bundled_dir_for(app, id);
            let dev = dev_dir_for(id);
            let resolved =
                resolve_with_root(id, root.as_deref(), bundled.as_deref(), Some(dev.as_path()));
            let remote = remote_target.and_then(|map| remote_artifact_for(map, id));
            let (source, installed_version, installed_stamp, missing) = match resolved {
                Some((_, src, stamp)) => (
                    src.to_string(),
                    Some(stamp.version),
                    Some(stamp.stamp),
                    false,
                ),
                None => ("missing".to_string(), None, None, true),
            };
            let local_ref = match (&installed_stamp, &installed_version) {
                (Some(stamp), Some(version)) => Some(InstalledStamp {
                    stamp: stamp.clone(),
                    version: version.clone(),
                    source_tag: None,
                }),
                _ => None,
            };
            let update_available = remote
                .is_some_and(|artifact| needs_remote_update(id, local_ref.as_ref(), artifact));
            RuntimeItemStatus {
                id: id.as_str().to_string(),
                label: id.label().to_string(),
                source,
                installed_version,
                installed_stamp,
                remote_version: remote.map(|a| a.version.clone()),
                remote_stamp: remote.map(|a| a.stamp.clone()),
                remote_size_bytes: remote.map(|a| a.size_bytes),
                update_available,
                missing,
                optional: id.is_optional(),
            }
        })
        .collect();
    RuntimesReport {
        target: target_key().to_string(),
        manifest_url: manifest_url(),
        runtimes_dir: root.map(|p| p.display().to_string()),
        remote_checked,
        remote_error,
        items,
    }
}

fn stop_helper_before_swap<R: tauri::Runtime>(app: &tauri::AppHandle<R>, id: RuntimeId) {
    match id {
        RuntimeId::Codex => {
            if let Some(agents) = app.try_state::<crate::agent::AgentState>() {
                agents.close_all();
            }
        }
        RuntimeId::Babeldoc => {
            crate::translation::translator::stop_active(app, Duration::from_secs(5));
        }
        RuntimeId::Yita => {
            crate::translation::yita::stop(app);
        }
        RuntimeId::TectonicCache => {}
    }
}

async fn download_and_install_one<F, S>(
    id: RuntimeId,
    artifact: &RemoteArtifact,
    managed_root: &Path,
    manifest_host: Option<&str>,
    allow_loopback_http: bool,
    mut emit_progress: F,
    before_swap: S,
) -> Result<(), String>
where
    F: FnMut(RuntimeProgressEvent),
    S: FnOnce() + Send + 'static,
{
    let parsed_url = is_allowed_download_url(&artifact.url, manifest_host, allow_loopback_http)?;
    let expected_sha = artifact.sha256.trim().to_ascii_lowercase();
    if expected_sha.len() != 64 || !expected_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "组件 {} 清单缺少合法的 SHA-256 校验值。",
            id.as_str()
        ));
    }

    let downloads_dir = managed_root.join(".downloads");
    tokio::fs::create_dir_all(&downloads_dir)
        .await
        .map_err(|e| e.to_string())?;
    let archive_path = downloads_dir.join(format!("{}-{}.tar.gz", id.as_str(), Uuid::new_v4()));
    let staging_dir = managed_root.join(format!(".staging-{}-{}", id.as_str(), Uuid::new_v4()));

    let result = async {
        emit_progress(RuntimeProgressEvent {
            id: id.as_str().to_string(),
            label: id.label().to_string(),
            phase: "downloading".to_string(),
            version: artifact.version.clone(),
            received: 0,
            total: (artifact.size_bytes > 0).then_some(artifact.size_bytes),
            error: None,
        });

        let client = crate::platform::network::transfer_client()?;
        let response = client
            .get(parsed_url)
            .send()
            .await
            .map_err(|e| format!("下载 {} 失败：{e}", id.label()))?;
        if !response.status().is_success() {
            return Err(format!(
                "下载 {} 返回 HTTP {}",
                id.label(),
                response.status().as_u16()
            ));
        }
        let total = response
            .content_length()
            .or_else(|| (artifact.size_bytes > 0).then_some(artifact.size_bytes));

        let mut file = tokio::fs::File::create(&archive_path)
            .await
            .map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut received: u64 = 0;
        let mut last_emitted: u64 = 0;
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("读取 {} 下载流失败：{e}", id.label()))?;
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
            hasher.update(&chunk);
            received += chunk.len() as u64;
            if received.saturating_sub(last_emitted) >= 256 * 1024 || total == Some(received) {
                last_emitted = received;
                emit_progress(RuntimeProgressEvent {
                    id: id.as_str().to_string(),
                    label: id.label().to_string(),
                    phase: "downloading".to_string(),
                    version: artifact.version.clone(),
                    received,
                    total,
                    error: None,
                });
            }
        }
        file.flush().await.map_err(|e| e.to_string())?;
        drop(file);

        emit_progress(RuntimeProgressEvent {
            id: id.as_str().to_string(),
            label: id.label().to_string(),
            phase: "verifying".to_string(),
            version: artifact.version.clone(),
            received,
            total,
            error: None,
        });

        let digest = format!("{:x}", hasher.finalize());
        if digest != expected_sha {
            return Err(format!(
                "{} 校验失败（SHA-256 不匹配），已丢弃下载文件。",
                id.label()
            ));
        }

        emit_progress(RuntimeProgressEvent {
            id: id.as_str().to_string(),
            label: id.label().to_string(),
            phase: "extracting".to_string(),
            version: artifact.version.clone(),
            received,
            total,
            error: None,
        });

        let archive_clone = archive_path.clone();
        let staging_clone = staging_dir.clone();
        let target_dir = managed_root.join(id.as_str());
        let artifact_stamp = artifact.stamp.trim().to_string();
        let artifact_version = artifact.version.trim().to_string();
        let final_version = tokio::task::spawn_blocking(move || -> Result<String, String> {
            extract_tar_gz(&archive_clone, &staging_clone)?;
            let installed = inspect_dir(id, &staging_clone)
                .ok_or_else(|| format!("解压后的 {} 目录结构不完整。", id.label()))?;
            let final_stamp = InstalledStamp {
                stamp: if artifact_stamp.is_empty() {
                    installed.stamp
                } else {
                    artifact_stamp
                },
                version: if artifact_version.is_empty() {
                    installed.version
                } else {
                    artifact_version
                },
                source_tag: Some("remote".to_string()),
            };
            write_meta(&staging_clone, id, &final_stamp, "remote")?;
            before_swap();
            atomic_swap_dir(&staging_clone, &target_dir)?;
            Ok(final_stamp.version)
        })
        .await
        .map_err(|e| format!("安装组件任务异常：{e}"))??;

        emit_progress(RuntimeProgressEvent {
            id: id.as_str().to_string(),
            label: id.label().to_string(),
            phase: "ready".to_string(),
            version: final_version,
            received,
            total,
            error: None,
        });
        Ok(())
    }
    .await;

    let _ = tokio::fs::remove_file(&archive_path).await;
    if result.is_err() {
        let _ = tokio::fs::remove_dir_all(&staging_dir).await;
    }
    result
}

/// Reports the status of all managed/bundled runtimes, optionally checking the
/// remote OSS manifest for available component updates.
#[tauri::command]
pub async fn runtimes_status(
    app: tauri::AppHandle,
    view: tauri::Webview,
    check_remote: Option<bool>,
) -> Result<RuntimesReport, String> {
    crate::ipc::trusted(&view)?;
    let want_remote = check_remote.unwrap_or(false);
    if !want_remote {
        let app_clone = app.clone();
        return tokio::task::spawn_blocking(move || build_report(&app_clone, None, false, None))
            .await
            .map_err(|e| format!("检查组件状态失败：{e}"));
    }
    let url = manifest_url();
    let pubkey = updater_pubkey(&app);
    let fetched = fetch_remote_manifest(&url, pubkey.as_deref(), cfg!(debug_assertions)).await;
    let app_clone = app.clone();
    tokio::task::spawn_blocking(move || match fetched {
        Ok((manifest, _)) => {
            let target_map = manifest.targets.get(target_key());
            build_report(&app_clone, target_map, true, None)
        }
        Err(err) => build_report(&app_clone, None, true, Some(err)),
    })
    .await
    .map_err(|e| format!("汇总组件状态失败：{e}"))
}

/// Downloads, verifies, and atomically installs missing or outdated runtimes.
/// Passing `ids` limits the operation to specific components (e.g. `["codex"]`).
#[tauri::command]
pub async fn runtimes_sync(
    app: tauri::AppHandle,
    view: tauri::Webview,
    ids: Option<Vec<String>>,
) -> Result<RuntimeSyncResult, String> {
    crate::ipc::trusted(&view)?;
    let lock = app.state::<RuntimeSyncLock>();
    let _guard = lock.0.lock().await;

    let managed_root = runtimes_root().ok_or("无法定位本地组件目录。")?;
    let explicit_selection = ids.as_ref().is_some_and(|raw| !raw.is_empty());
    let selected: Vec<RuntimeId> = match ids {
        Some(raw) if !raw.is_empty() => {
            let mut parsed = Vec::new();
            for item in raw {
                let id = RuntimeId::parse(&item).ok_or_else(|| format!("未知组件名称：{item}"))?;
                if !parsed.contains(&id) {
                    parsed.push(id);
                }
            }
            parsed
        }
        _ => RuntimeId::ALL.to_vec(),
    };

    let url = manifest_url();
    let pubkey = updater_pubkey(&app);
    let (manifest, manifest_host) =
        fetch_remote_manifest(&url, pubkey.as_deref(), cfg!(debug_assertions)).await?;
    let target_map = manifest
        .targets
        .get(target_key())
        .ok_or_else(|| format!("组件清单暂未发布 {} 平台包。", target_key()))?;

    let mut updated = Vec::new();
    let mut skipped = Vec::new();
    for id in selected {
        let Some(artifact) = remote_artifact_for(target_map, id) else {
            skipped.push(id.as_str().to_string());
            continue;
        };
        let app_for_resolve = app.clone();
        let root_for_resolve = managed_root.clone();
        let current = tokio::task::spawn_blocking(move || {
            let bundled = bundled_dir_for(&app_for_resolve, id);
            let dev = dev_dir_for(id);
            resolve_with_root(
                id,
                Some(&root_for_resolve),
                bundled.as_deref(),
                Some(dev.as_path()),
            )
            .map(|(_, _, stamp)| stamp)
        })
        .await
        .map_err(|e| format!("检测本地组件版本失败：{e}"))?;
        if !explicit_selection && id.is_optional() && current.is_none() {
            skipped.push(id.as_str().to_string());
            continue;
        }
        if !needs_remote_update(id, current.as_ref(), artifact) {
            skipped.push(id.as_str().to_string());
            continue;
        }
        let app_for_emit = app.clone();
        let app_for_stop = app.clone();
        let install_res = download_and_install_one(
            id,
            artifact,
            &managed_root,
            manifest_host.as_deref(),
            cfg!(debug_assertions),
            move |payload| {
                let _ = app_for_emit.emit(PROGRESS_EVENT, payload);
            },
            move || stop_helper_before_swap(&app_for_stop, id),
        )
        .await;
        if let Err(err) = install_res {
            let _ = app.emit(
                PROGRESS_EVENT,
                RuntimeProgressEvent {
                    id: id.as_str().to_string(),
                    label: id.label().to_string(),
                    phase: "error".to_string(),
                    version: artifact.version.clone(),
                    received: 0,
                    total: None,
                    error: Some(err.clone()),
                },
            );
            return Err(err);
        }
        if id == RuntimeId::Yita {
            crate::translation::yita::refresh(&app);
        }
        updated.push(id.as_str().to_string());
    }

    let app_for_report = app.clone();
    let target_map_owned = target_map.clone();
    let report = tokio::task::spawn_blocking(move || {
        build_report(&app_for_report, Some(&target_map_owned), true, None)
    })
    .await
    .map_err(|e| format!("生成组件状态报告失败：{e}"))?;
    Ok(RuntimeSyncResult {
        updated,
        skipped,
        report,
    })
}

#[cfg(test)]
mod tests {
    use super::security::{decode_minisign_pubkey, tar_command};
    use super::store::preserve_one;
    use super::*;
    use std::fs;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use tempfile::tempdir;

    fn make_codex_dir(dir: &Path, version: &str) {
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let exe = format!("codex{}", std::env::consts::EXE_SUFFIX);
        fs::write(bin.join(&exe), b"fake-codex-binary").unwrap();
        let manifest = serde_json::json!({
            "version": version,
            "entrypoint": format!("bin/{exe}"),
        });
        fs::write(
            dir.join("codex-package.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
    }

    fn make_babeldoc_dir(dir: &Path, stamp: &str) {
        let py = dir.join("python");
        fs::create_dir_all(&py).unwrap();
        let exe = if cfg!(windows) {
            "python/python.exe"
        } else {
            "python/bin/python3.11"
        };
        let exe_path = dir.join(exe);
        fs::create_dir_all(exe_path.parent().unwrap()).unwrap();
        fs::write(&exe_path, b"fake-python").unwrap();
        let manifest = serde_json::json!({
            "stamp": stamp,
            "executable": exe,
            "python": "3.11.15",
            "packages": ["babeldoc==0.6.2"]
        });
        fs::write(
            dir.join("capsio-babeldoc.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn resolve_prefers_newer_codex_and_migrated_runtimes_survive_lean_updates() {
        let tmp = tempdir().unwrap();
        let managed = tmp.path().join("managed");
        let bundled = tmp.path().join("bundled");
        make_codex_dir(&managed.join("codex"), "0.177.4");
        make_codex_dir(&bundled.join("codex"), "0.158.0");

        let (dir, src, stamp) = resolve_with_root(
            RuntimeId::Codex,
            Some(&managed),
            Some(&bundled.join("codex")),
            None,
        )
        .unwrap();
        assert_eq!(src, "managed");
        assert_eq!(dir, managed.join("codex"));
        assert_eq!(stamp.version, "0.177.4");

        make_codex_dir(&bundled.join("codex"), "0.180.0");
        let (dir, src, stamp) = resolve_with_root(
            RuntimeId::Codex,
            Some(&managed),
            Some(&bundled.join("codex")),
            None,
        )
        .unwrap();
        assert_eq!(src, "bundled");
        assert_eq!(dir, bundled.join("codex"));
        assert_eq!(stamp.version, "0.180.0");

        let (dir, src, _) =
            resolve_with_root(RuntimeId::Codex, Some(&managed), None, None).unwrap();
        assert_eq!(src, "managed");
        assert_eq!(dir, managed.join("codex"));
    }

    #[test]
    fn preserve_one_migrates_babeldoc_and_skips_matching_stamp() {
        let tmp = tempdir().unwrap();
        let managed = tmp.path().join("managed");
        let bundled = tmp.path().join("bundled-babeldoc");
        make_babeldoc_dir(&bundled, "stamp-aaa");

        assert!(preserve_one(RuntimeId::Babeldoc, &bundled, &managed).unwrap());
        let installed = inspect_dir(RuntimeId::Babeldoc, &managed.join("babeldoc")).unwrap();
        assert_eq!(installed.stamp, "stamp-aaa");
        assert_eq!(installed.version, "0.6.2 (Python 3.11.15)");

        let bundled2 = tmp.path().join("bundled-babeldoc-2");
        make_babeldoc_dir(&bundled2, "stamp-aaa");
        assert!(!preserve_one(RuntimeId::Babeldoc, &bundled2, &managed).unwrap());
    }

    #[tokio::test]
    async fn download_and_install_verifies_sha256_and_atomically_swaps() {
        let tmp = tempdir().unwrap();
        let src_pkg = tmp.path().join("src-codex");
        make_codex_dir(&src_pkg, "0.178.0");
        let archive = tmp.path().join("codex-0.178.0.tar.gz");
        let status = tar_command()
            .args(["-czf"])
            .arg(&archive)
            .arg("-C")
            .arg(&src_pkg)
            .arg(".")
            .status()
            .unwrap();
        assert!(status.success());

        let bytes = fs::read(&archive).unwrap();
        let good_sha = format!("{:x}", Sha256::digest(&bytes));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let body = bytes.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req = [0u8; 1024];
                    let _ = stream.read(&mut req);
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&body);
                }
            }
        });

        let managed = tmp.path().join("managed");
        make_codex_dir(&managed.join("codex"), "0.177.4");

        let bad_artifact = RemoteArtifact {
            version: "0.178.0".into(),
            stamp: "0.178.0".into(),
            url: format!("http://{addr}/codex.tar.gz"),
            sha256: "0".repeat(64),
            size_bytes: bytes.len() as u64,
        };
        let err = download_and_install_one(
            RuntimeId::Codex,
            &bad_artifact,
            &managed,
            None,
            true,
            |_| {},
            || {},
        )
        .await
        .unwrap_err();
        assert!(err.contains("SHA-256"), "unexpected err: {err}");
        assert_eq!(
            inspect_dir(RuntimeId::Codex, &managed.join("codex"))
                .unwrap()
                .version,
            "0.177.4"
        );

        let good_artifact = RemoteArtifact {
            sha256: good_sha,
            ..bad_artifact
        };
        let mut phases = Vec::new();
        download_and_install_one(
            RuntimeId::Codex,
            &good_artifact,
            &managed,
            None,
            true,
            |ev| phases.push(ev.phase),
            || {},
        )
        .await
        .unwrap();
        assert!(phases.contains(&"downloading".to_string()));
        assert!(phases.contains(&"verifying".to_string()));
        assert!(phases.contains(&"extracting".to_string()));
        assert_eq!(phases.last().map(String::as_str), Some("ready"));
        assert_eq!(
            inspect_dir(RuntimeId::Codex, &managed.join("codex"))
                .unwrap()
                .version,
            "0.178.0"
        );
        let _ = server.join();
    }

    #[test]
    fn resolves_engines_layout_and_quick_translate_executables_with_legacy_fallback() {
        let tmp = tempdir().unwrap();
        let res = tmp.path().join("resources");
        let qt = res.join("engines").join("quick-translate");
        fs::create_dir_all(&qt).unwrap();
        let new_exe = if cfg!(windows) {
            "capsio-translate.exe"
        } else {
            "capsio-translate"
        };
        fs::write(qt.join(new_exe), b"fake-translate").unwrap();
        fs::write(qt.join("capsio-source.sha256"), b"abcdef1234567890").unwrap();

        assert_eq!(find_bundled_in(&res, RuntimeId::Yita), Some(qt.clone()));
        let stamp = inspect_dir(RuntimeId::Yita, &qt).unwrap();
        assert_eq!(stamp.stamp, "abcdef1234567890");
        assert_eq!(
            quick_translate_executable(&qt)
                .unwrap()
                .file_name()
                .unwrap(),
            new_exe
        );

        let legacy_res = tmp.path().join("legacy-resources");
        let legacy_qt = legacy_res.join("yita");
        fs::create_dir_all(&legacy_qt).unwrap();
        let old_exe = if cfg!(windows) {
            "Yita.Desktop.exe"
        } else {
            "Yita.Desktop"
        };
        fs::write(legacy_qt.join(old_exe), b"legacy-translate").unwrap();
        assert_eq!(
            find_bundled_in(&legacy_res, RuntimeId::Yita),
            Some(legacy_qt.clone())
        );
        assert!(inspect_dir(RuntimeId::Yita, &legacy_qt).is_some());
        assert_eq!(
            quick_translate_executable(&legacy_qt)
                .unwrap()
                .file_name()
                .unwrap(),
            old_exe
        );
    }

    #[test]
    fn manifest_signature_and_artifact_host_checks_reject_tampering() {
        let pinned_b64 = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEwMDdGQTY2RTEyQ0JFMTkKUldRWnZpemhadm9IRVB6dytPSlE5Q3NJT0VUYURzcXVsWTJIT3J2OG5PKzRYa3lqU2VUZXRpOFQK";
        assert!(decode_minisign_pubkey(pinned_b64).is_ok());

        let vec_pk = "RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
        let vec_sig = "untrusted comment: signature from minisign secret key\nRWQf6LRCGA9i59SLOFxz6NxvbvFiQJocZoIFopUB0xffsyOV bungled";
        assert!(verify_manifest_signature(vec_pk, b"test", vec_sig).is_err());

        assert!(is_allowed_download_url(
            "https://capsio-download.oss-cn-hangzhou.aliyuncs.com/capsio/runtimes/codex.tar.gz",
            Some("capsio-download.oss-cn-hangzhou.aliyuncs.com"),
            false
        )
        .is_ok());
        assert!(is_allowed_download_url(
            "https://evil.example.com/codex.tar.gz",
            Some("capsio-download.oss-cn-hangzhou.aliyuncs.com"),
            false
        )
        .is_err());
    }

    #[test]
    fn only_system_selection_translator_is_marked_optional_for_on_demand_download() {
        assert!(RuntimeId::Yita.is_optional());
        assert!(!RuntimeId::Codex.is_optional());
        assert!(!RuntimeId::Babeldoc.is_optional());
        assert!(!RuntimeId::TectonicCache.is_optional());
    }
}
