//! Unpacking a zip (an Overleaf download, say) into a new manuscript folder, safely.

use super::*;

/// A manuscript folder that was just created from a zip or a Git repository.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub(super) folder: String,
    /// Paths inside the new folder, with forward slashes.
    pub(super) files: Vec<String>,
}

/// A file or folder name that Windows, macOS and Linux all accept.
pub(super) fn safe_name(name: &str) -> String {
    let cleaned = capsio_core::paths::replace_refused(name, '_');
    // Windows drops trailing dots and spaces, which would merge different names.
    let cleaned = cleaned.trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        "_".into()
    } else if capsio_core::paths::windows_device(cleaned) {
        format!("_{cleaned}")
    } else {
        cleaned.to_owned()
    }
}

/// The parts of an archive path to write, nothing for system clutter, and an error for
/// paths that would escape the folder.
pub(super) fn entry_path(name: &str) -> Result<Option<Vec<String>>, String> {
    if name.starts_with('/') || name.split('/').any(|part| part == "..") {
        return Err(format!("压缩包里有不安全的路径：{name}"));
    }
    let parts: Vec<&str> = name
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    let Some(last) = parts.last() else {
        return Ok(None);
    };
    if parts[0] == "__MACOSX"
        || last.starts_with("._")
        || [".DS_Store", "Thumbs.db", "desktop.ini"].contains(last)
    {
        return Ok(None);
    }
    Ok(Some(parts.iter().map(|part| safe_name(part)).collect()))
}

/// `base`, or `base 2`, `base 3`… whichever the project folder does not have yet.
pub(super) fn unique_folder(root: &Path, base: &str) -> String {
    let base = if base.is_empty() || base == "_" {
        "manuscript"
    } else {
        base
    };
    let existing: HashSet<String> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_lowercase())
        .collect();
    (1..)
        .map(|n| {
            if n == 1 {
                base.to_owned()
            } else {
                format!("{base} {n}")
            }
        })
        .find(|name| {
            let name = name.to_lowercase();
            !existing.contains(&name) && !existing.contains(&format!(".{name}.importing"))
        })
        .unwrap_or_else(|| base.to_owned())
}

/// Unpacks a zip into a new folder of the project. A single top folder that holds
/// everything (what zipping a folder produces) is not kept.
pub(super) fn unpack(zip: &[u8], root: &Path, hint: &str) -> Result<Imported, String> {
    let items = crate::documents::archive::list(zip, ZIP_ENTRIES)?;
    let mut files = Vec::new();
    let mut total = 0u64;
    for item in &items {
        if let Some(parts) = entry_path(&item.name)? {
            total += item.size;
            if total > UNPACKED_LIMIT {
                return Err("压缩包解压后超过 1 GB。".into());
            }
            files.push((parts, item));
        }
    }
    let Some(first) = files.first().map(|(parts, _)| parts[0].clone()) else {
        return Err("压缩包里没有文件。".into());
    };
    if files
        .iter()
        .all(|(parts, _)| parts.len() > 1 && parts[0] == first)
    {
        for (parts, _) in &mut files {
            parts.remove(0);
        }
    }
    let mut seen = HashSet::new();
    for (parts, _) in &files {
        if !seen.insert(parts.join("/").to_lowercase()) {
            return Err(format!("压缩包里有重名的文件：{}", parts.join("/")));
        }
    }
    let folder = unique_folder(root, &safe_name(hint.trim()));
    let staging = root.join(format!(".{folder}.importing"));
    let _ = std::fs::remove_dir_all(&staging);
    let written = (|| {
        for (parts, item) in &files {
            let path = parts
                .iter()
                .fold(staging.clone(), |path, part| path.join(part));
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(&path, crate::documents::archive::extract(zip, item)?)
                .map_err(|e| e.to_string())?;
        }
        std::fs::rename(&staging, root.join(&folder)).map_err(|e| e.to_string())
    })();
    if let Err(error) = written {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    let mut paths: Vec<String> = files.iter().map(|(parts, _)| parts.join("/")).collect();
    paths.sort();
    Ok(Imported {
        folder,
        files: paths,
    })
}

pub(super) fn writing_folder(state: &AppState, project: &str) -> Result<PathBuf, String> {
    crate::research::writing_root(&state.storage, &state.files, project)
}
