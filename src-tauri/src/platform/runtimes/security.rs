//! Security verification for remote runtime updates: HTTPS + trusted-host allowlist,
//! Ed25519 minisign manifest signature validation, and two-stage TarSlip protection.

use base64::Engine as _;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn is_trusted_artifact_host(host: &str, manifest_host: Option<&str>) -> bool {
    let lower = host.to_ascii_lowercase();
    if let Some(mhost) = manifest_host {
        if lower == mhost.to_ascii_lowercase() {
            return true;
        }
    }
    lower == "capsio.cloud"
        || lower.ends_with(".capsio.cloud")
        || lower == "capsio-download.oss-cn-hangzhou.aliyuncs.com"
}

pub(super) fn is_allowed_download_url(
    raw: &str,
    manifest_host: Option<&str>,
    allow_loopback_http: bool,
) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw).map_err(|e| format!("下载地址无效：{e}"))?;
    match parsed.scheme() {
        "https" => {
            if let Some(host) = parsed.host_str() {
                if manifest_host.is_some() && !is_trusted_artifact_host(host, manifest_host) {
                    return Err(format!("拒绝从非受信域名下载组件包：{host}"));
                }
            } else {
                return Err("下载地址缺少主机名。".into());
            }
            Ok(parsed)
        }
        "http" if allow_loopback_http => match parsed.host_str() {
            Some("127.0.0.1" | "localhost") => Ok(parsed),
            _ => Err("仅允许通过 HTTPS 下载组件包。".into()),
        },
        _ => Err("仅允许通过 HTTPS 下载组件包。".into()),
    }
}

pub(super) fn updater_pubkey<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(super) fn decode_minisign_pubkey(raw: &str) -> Result<minisign_verify::PublicKey, String> {
    let trimmed = raw.trim();
    if let Ok(pk) = minisign_verify::PublicKey::decode(trimmed) {
        return Ok(pk);
    }
    if let Ok(decoded_bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) {
        if let Ok(decoded_text) = std::str::from_utf8(&decoded_bytes) {
            if let Ok(pk) = minisign_verify::PublicKey::decode(decoded_text.trim()) {
                return Ok(pk);
            }
        }
    }
    minisign_verify::PublicKey::from_base64(trimmed).map_err(|e| format!("更新公钥格式无效：{e}"))
}

fn decode_minisign_signature(raw: &str) -> Result<minisign_verify::Signature, String> {
    let trimmed = raw.trim();
    if let Ok(sig) = minisign_verify::Signature::decode(trimmed) {
        return Ok(sig);
    }
    if let Ok(decoded_bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) {
        if let Ok(decoded_text) = std::str::from_utf8(&decoded_bytes) {
            if let Ok(sig) = minisign_verify::Signature::decode(decoded_text.trim()) {
                return Ok(sig);
            }
        }
    }
    Err("组件清单签名格式无效。".into())
}

/// Verifies a detached minisign Ed25519 signature over raw `manifest.json` bytes using the
/// app's pinned Tauri updater public key.
pub(super) fn verify_manifest_signature(
    pubkey_raw: &str,
    manifest_bytes: &[u8],
    sig_raw: &str,
) -> Result<(), String> {
    let pk = decode_minisign_pubkey(pubkey_raw)?;
    let sig = decode_minisign_signature(sig_raw)?;
    pk.verify(manifest_bytes, &sig, true)
        .map_err(|_| "组件清单数字签名校验失败，已拒绝加载。".to_string())
}

fn tar_executable() -> PathBuf {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        root.join("System32").join("tar.exe")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/usr/bin/tar")
    }
}

pub(super) fn tar_command() -> Command {
    let mut cmd = Command::new(tar_executable());
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Inspects a `.tar.gz` archive before extraction to reject path traversal (`..`),
/// absolute paths, Windows drive prefixes, hardlinks, device nodes, and unsafe symlinks
/// (TarSlip defense).
pub(super) fn validate_tar_entries(archive: &Path) -> Result<(), String> {
    let output = tar_command()
        .args(["-tzf"])
        .arg(archive)
        .output()
        .map_err(|e| format!("无法调用系统 tar 校验压缩包：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("组件压缩包校验失败：{}", stderr.trim()));
    }
    let listing = String::from_utf8_lossy(&output.stdout);
    let mut count = 0usize;
    for raw_line in listing.lines() {
        let entry = raw_line.trim();
        if entry.is_empty() {
            continue;
        }
        count += 1;
        if entry.starts_with('/') || entry.starts_with('\\') || entry.contains('\0') {
            return Err(format!("组件压缩包包含非法绝对路径：{entry}"));
        }
        // Reject Windows drive letters like C:...
        let bytes = entry.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return Err(format!("组件压缩包包含非法驱动器路径：{entry}"));
        }
        for segment in entry.split(['/', '\\']) {
            if segment == ".." {
                return Err(format!("组件压缩包包含路径穿越条目：{entry}"));
            }
        }
    }
    if count == 0 {
        return Err("组件压缩包为空。".into());
    }

    // Second pass with `-tvzf` to check entry types (mode prefix char is ASCII across all locales).
    let verbose = tar_command()
        .args(["-tvzf"])
        .arg(archive)
        .output()
        .map_err(|e| format!("无法校验压缩包条目类型：{e}"))?;
    if !verbose.status.success() {
        let stderr = String::from_utf8_lossy(&verbose.stderr);
        return Err(format!("组件压缩包元数据校验失败：{}", stderr.trim()));
    }
    let v_listing = String::from_utf8_lossy(&verbose.stdout);
    for line in v_listing.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match trimmed.as_bytes().first().copied() {
            Some(b'h') => {
                return Err(format!("组件压缩包包含禁止的硬链接条目：{trimmed}"));
            }
            Some(b'c' | b'b' | b'p') => {
                return Err(format!("组件压缩包包含非法设备/管道条目：{trimmed}"));
            }
            Some(b'l') => {
                if cfg!(windows) {
                    return Err(format!("组件压缩包包含禁止的符号链接条目：{trimmed}"));
                }
                // On Unix/macOS, Python runtimes may contain internal relative symlinks
                // (e.g. `bin/python3 -> python3.11`), but never absolute or `..`-escaping ones.
                let Some((_, link_target)) = trimmed.rsplit_once(" -> ") else {
                    return Err(format!("组件压缩包包含无法识别的符号链接：{trimmed}"));
                };
                let target = link_target.trim();
                if target.starts_with('/')
                    || target.starts_with('\\')
                    || target.split(['/', '\\']).any(|seg| seg == "..")
                {
                    return Err(format!("组件压缩包包含越界符号链接：{trimmed}"));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Post-extraction verification inside `.staging-*` before swapping into live runtimes dir:
/// guarantees no symlink escapes the staging root (and on Windows no symlink exists at all).
pub(super) fn verify_extracted_tree(root: &Path) -> Result<(), String> {
    let canonical_root = fs::canonicalize(root).map_err(|e| format!("校验解压目录失败：{e}"))?;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).map_err(|e| format!("读取解压目录失败：{e}"))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() {
                if cfg!(windows) {
                    return Err(format!("解压目录包含禁止的符号链接：{}", path.display()));
                }
                let raw_target = fs::read_link(&path).map_err(|e| e.to_string())?;
                if raw_target.is_absolute() {
                    return Err(format!("解压目录包含绝对符号链接：{}", path.display()));
                }
                let resolved = fs::canonicalize(&path)
                    .map_err(|_| format!("解压目录包含悬空或非法符号链接：{}", path.display()))?;
                if !resolved.starts_with(&canonical_root) {
                    return Err(format!("解压目录包含越界符号链接：{}", path.display()));
                }
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

pub(super) fn extract_tar_gz(archive: &Path, destination: &Path) -> Result<(), String> {
    validate_tar_entries(archive)?;
    fs::create_dir_all(destination).map_err(|e| e.to_string())?;
    let output = tar_command()
        .args(["-xzf"])
        .arg(archive)
        .arg("-C")
        .arg(destination)
        .output()
        .map_err(|e| format!("无法解压组件包：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("解压组件包失败：{}", stderr.trim()));
    }
    verify_extracted_tree(destination)?;
    Ok(())
}
