//! Writing synced files into the project folders, and giving a synced project a literature folder.

use super::*;

pub(super) fn target(root: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .fold(root.to_path_buf(), |path, part| path.join(part))
}

/// The file still has the size and time the scan saw, so nobody edited it since.
pub(super) fn untouched(path: &Path, size: u64, modified: i64) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.len() == size && modified_ms(&meta) == modified)
}

/// Write through a temporary file in the same folder, then move it into place.
pub(super) fn write_file(path: &Path, bytes: &[u8]) -> Result<Entry, String> {
    write_file_with_hash(path, bytes, None)
}

/// Like [`write_file`], reusing a pre-verified SHA-256 hex digest when available so
/// large downloads are never hashed twice.
pub(super) fn write_file_with_hash(
    path: &Path,
    bytes: &[u8],
    known_hash: Option<String>,
) -> Result<Entry, String> {
    let parent = path.parent().ok_or("同步路径无效。")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = parent.join(format!(".scientify-sync-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    let meta = fs::metadata(path).map_err(|error| error.to_string())?;
    let hash = known_hash.unwrap_or_else(|| format!("{:x}", Sha256::digest(bytes)));
    Ok(Entry {
        revision: 0,
        hash: Some(hash),
        size: meta.len(),
        modified: modified_ms(&meta),
    })
}

/// A synced project without a literature folder on this device gets one in Documents.
pub(super) fn ensure_library(
    device: &Device<'_>,
    project: &str,
    info: &Value,
) -> Result<PathBuf, String> {
    if let Some(root) = device.library.root(project)? {
        return Ok(root);
    }
    let name = info["name"].as_str().unwrap_or_default();
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .chars()
        .take(60)
        .collect();
    let short: String = project.chars().take(8).collect();
    let folder = device.documents.join(if clean.is_empty() {
        format!("project-{short}")
    } else {
        format!("{clean} ({short})")
    });
    fs::create_dir_all(&folder).map_err(|error| format!("无法创建文献文件夹：{error}"))?;
    device.library.mount(project, &folder)?;
    Ok(folder)
}
