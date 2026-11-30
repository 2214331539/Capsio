//! Which device translates which paper: claims kept in the library's translations folder, and what this device remembers.

use super::*;

pub(super) fn claims_of(folder: &Path) -> Vec<Claims> {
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
pub(super) fn taken(others: &[Claims], me: &str, fingerprint: &str, at: u64, wanted: bool) -> bool {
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

pub(super) fn write_claims(folder: &Path, claims: &Claims) -> Result<(), String> {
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

pub(super) fn local_path<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> PathBuf {
    base(app).join("state.json")
}
pub(super) fn load_local<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Local {
    std::fs::read(local_path(app))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}
pub(super) fn save_local<R: tauri::Runtime>(app: &tauri::AppHandle<R>, local: &Local) {
    let path = local_path(app);
    if let Some(folder) = path.parent() {
        let _ = std::fs::create_dir_all(folder);
    }
    if let Ok(bytes) = serde_json::to_vec(local) {
        let partial = path.with_extension("partial");
        let _ = std::fs::write(&partial, bytes).and_then(|()| std::fs::rename(&partial, &path));
    }
}
