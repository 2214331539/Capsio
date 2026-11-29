//! Finding the project's files on this device: which ones sync, and their hashes.

use super::*;

/// The server's path rules, so nothing is pushed that it would refuse.
pub(crate) fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.starts_with('/')
        && !path
            .chars()
            .any(|c| matches!(c, '\0' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != ".." && part.trim() == part)
}

/// Whether a file or folder (by project-relative path) takes part in sync.
pub(super) fn include(domain: Domain, rel: &str, name: &str, dir: bool) -> bool {
    if !valid_path(rel) {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    if !dir
        && (name.starts_with("~$")
            || [".tmp", ".part", ".crdownload", ".download", ".swp"]
                .iter()
                .any(|suffix| lower.ends_with(suffix))
            || matches!(lower.as_str(), ".ds_store" | "thumbs.db" | "desktop.ini"))
    {
        return false;
    }
    match domain {
        // The library index and operation marker are per device; note images and
        // paper records (references and highlights, one file per PDF) travel.
        Domain::Library => {
            if rel == ".scientify" {
                return dir;
            }
            if let Some(rest) = rel.strip_prefix(".scientify/") {
                return (dir && matches!(rest, "note-assets" | "papers" | "translations"))
                    || rest.starts_with("note-assets/")
                    || (!dir && rest.starts_with("papers/") && rest.ends_with(".json"))
                    || (!dir && rest.starts_with("translations/") && rest.ends_with(".pdf"))
                    || (!dir
                        && rest.starts_with("translations/")
                        && rest.ends_with(".claims.json"));
            }
            !name.starts_with('.')
        }
        Domain::Code | Domain::Writing | Domain::Workspace => {
            if name.starts_with(".scientify") {
                return false;
            }
            if dir {
                !CODE_SKIP.contains(&name)
            } else {
                !lower.ends_with(".pyc") && !lower.ends_with(".pyo")
            }
        }
        Domain::Asset => !name.starts_with('.'),
        // One file per page, nothing in subfolders.
        Domain::Doc => {
            !dir && !rel.contains('/') && !name.starts_with('.') && lower.ends_with(".json")
        }
        _ => false,
    }
}

pub(super) fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 1 << 16];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

pub(super) fn modified_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_millis() as i64)
}

/// Every syncable file under `root`, reusing the last hash when size and time match.
pub(super) fn scan(
    root: &Path,
    domain: Domain,
    known: &BTreeMap<String, Entry>,
    skipped: &mut usize,
) -> Result<BTreeMap<String, Item>, String> {
    let mut found = BTreeMap::new();
    if !root.is_dir() {
        if known.iter().any(|(name, entry)| {
            name.starts_with(&format!("{}/", domain.name())) && entry.hash.is_some()
        }) {
            return Err(format!(
                "同步目录暂时不可用，已停止同步以避免误删：{}",
                root.display()
            ));
        }
        return Ok(found);
    }
    let mut pending = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = pending.pop() {
        let entries = fs::read_dir(&dir).map_err(|error| format!("无法读取同步目录：{error}"))?;
        for entry in entries {
            let entry = entry.map_err(|error| format!("无法读取同步文件：{error}"))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let kind = entry.file_type().map_err(|error| error.to_string())?;
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if kind.is_symlink() {
                let prefix = key(domain, &rel);
                if known.iter().any(|(name, entry)| {
                    entry.hash.is_some()
                        && (name == &prefix || name.starts_with(&format!("{prefix}/")))
                }) {
                    return Err(format!("已同步路径变成链接，已停止同步：{rel}"));
                }
                continue;
            }
            if !include(domain, &rel, &name, kind.is_dir()) {
                continue;
            }
            if kind.is_dir() {
                pending.push((entry.path(), rel));
                continue;
            }
            let meta = entry
                .metadata()
                .map_err(|error| format!("无法读取同步文件 {rel}：{error}"))?;
            if !kind.is_file() || meta.len() > MAX_FILE_BYTES {
                if known
                    .get(&key(domain, &rel))
                    .is_some_and(|entry| entry.hash.is_some())
                {
                    return Err(format!(
                        "已同步文件暂时无法读取或超过 200 MB，已停止同步：{rel}"
                    ));
                }
                *skipped += 1;
                continue;
            }
            let (size, modified) = (meta.len(), modified_ms(&meta));
            let cached = known
                .get(&key(domain, &rel))
                .filter(|entry| entry.size == size && entry.modified == modified)
                .and_then(|entry| entry.hash.clone());
            let hash = cached
                .map_or_else(|| hash_file(&entry.path()), Ok)
                .map_err(|error| format!("无法读取同步文件 {rel}：{error}"))?;
            found.insert(
                rel,
                Item::File {
                    path: entry.path(),
                    hash,
                    size,
                    modified,
                },
            );
            if found.len() > MAX_FILES {
                return Err("同步目录中的文件超过 20000 个，请整理后再同步。".into());
            }
        }
    }
    Ok(found)
}
