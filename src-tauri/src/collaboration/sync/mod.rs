//! Project sync: keep a project's files and records the same on every device.
//!
//! Each device remembers, per project, the revision and content hash of every
//! synced file and record as of its last sync. A sync pulls what the server
//! changed since the device's cursor, scans the local folders and records, and
//! then for each item:
//! - applies the remote change when the local copy is unchanged since the last sync;
//! - pushes the local change when the remote copy is unchanged;
//! - keeps both when both changed: the remote version keeps the name and the
//!   local one is saved as a conflict copy, so no edit is lost.
//!
//! Edits made by the AI agent or other programs are found by the scan, so no
//! save hook has to report them.

use capsio_core::{library::LocalLibrary, research::ResearchFiles, storage::Storage};
mod state;
pub(crate) use state::*;
mod remote;
pub(crate) use remote::*;
mod plan;
use plan::*;
mod scan;
pub(crate) use scan::*;
mod records;
use records::*;
mod files;
use files::*;
pub(crate) mod resolution;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::UNIX_EPOCH,
};

const PULL_PAGE: u64 = 500;
const PUSH_BATCH: usize = 100;
const PUSH_BATCH_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
const MAX_FILES: usize = 20_000;

/// Folders a code root never syncs: environments, caches and version control.
const CODE_SKIP: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    "node_modules",
    ".ipynb_checkpoints",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
];
/// Project fields that follow it to other devices; folders and shelf settings stay local.
const PROJECT_FIELDS: &[&str] = &[
    "name",
    "question",
    "color",
    "description",
    "manuscripts",
    "manuscriptsDismissed",
    "aiInstructions",
];
/// Fields older versions do not send: project info without them leaves them as they are.
const PROJECT_FIELDS_ADDED: &[&str] = &["manuscripts", "manuscriptsDismissed", "aiInstructions"];
/// Experiment fields that only make sense on this device.
const EXPERIMENT_LOCAL: &[&str] = &["python", "root"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Domain {
    Library,
    Code,
    Asset,
    /// Document pages (`workspace/docs/<project>`), merged block by block when both sides change.
    Doc,
    /// The writing folder, where manuscripts live (`research::writing_root`).
    Writing,
    /// The AI workspace, where the assistant leaves what it makes (`research::ai_root`).
    Workspace,
    Project,
    Record,
    Experiment,
    Run,
}

impl Domain {
    const ALL: [Domain; 10] = [
        Domain::Library,
        Domain::Code,
        Domain::Asset,
        Domain::Doc,
        Domain::Writing,
        Domain::Workspace,
        Domain::Project,
        Domain::Record,
        Domain::Experiment,
        Domain::Run,
    ];
    pub(crate) fn name(self) -> &'static str {
        match self {
            Domain::Library => "library",
            Domain::Code => "code",
            Domain::Asset => "asset",
            Domain::Doc => "doc",
            Domain::Writing => "writing",
            Domain::Workspace => "ai",
            Domain::Project => "project",
            Domain::Record => "record",
            Domain::Experiment => "experiment",
            Domain::Run => "run",
        }
    }
    fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|domain| domain.name() == value)
    }
    fn is_file(self) -> bool {
        matches!(
            self,
            Domain::Library
                | Domain::Code
                | Domain::Asset
                | Domain::Doc
                | Domain::Writing
                | Domain::Workspace
        )
    }
    fn collection(self) -> Option<&'static str> {
        match self {
            Domain::Record => Some("records"),
            Domain::Experiment => Some("experiments"),
            Domain::Run => Some("runs"),
            _ => None,
        }
    }
}

fn key(domain: Domain, path: &str) -> String {
    format!("{}/{path}", domain.name())
}

fn split_key(key: &str) -> Option<(Domain, &str)> {
    let (domain, path) = key.split_once('/')?;
    Some((Domain::parse(domain)?, path))
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome {
    pub pulled: usize,
    pub applied: usize,
    pub pushed: usize,
    pub conflicts: usize,
    pub skipped: usize,
    /// Remote changes left for the next sync, for example while an agent edits code.
    pub deferred: usize,
    pub errors: Vec<String>,
    pub changed: BTreeSet<&'static str>,
    pub library_root: Option<String>,
    pub last_sync_at: String,
}

fn remote_revision(entity: &Value) -> u64 {
    entity["revision"].as_u64().unwrap_or(0)
}

fn remote_hash(entity: &Value) -> Option<&str> {
    if entity["deleted"] == true {
        None
    } else {
        entity["hash"].as_str()
    }
}

/// Sync one project with the server. Safe to repeat: every step is idempotent.
pub(crate) async fn sync(
    device: &Device<'_>,
    remote: &Remote<'_>,
    project: &str,
) -> Result<Outcome, String> {
    let data = device.storage.load()?.ok_or_else(|| {
        String::from(crate::error::AppError::coded(
            crate::error::ErrorKind::Failed,
            "sync.workspace_not_loaded",
            "工作区尚未载入。",
        ))
    })?;
    let info = data["projects"]
        .as_array()
        .and_then(|projects| projects.iter().find(|item| item["id"] == project))
        .cloned()
        .ok_or_else(|| {
            String::from(crate::error::AppError::coded(
                crate::error::ErrorKind::NotFound,
                "sync.project_not_found",
                "项目不存在。",
            ))
        })?;
    let role = info["collaborationRole"]
        .as_str()
        .ok_or_else(|| {
            String::from(crate::error::AppError::coded(
                crate::error::ErrorKind::Failed,
                "sync.not_enabled",
                "该项目没有开启云同步。",
            ))
        })?
        .to_string();
    let can_push = |domain: Domain| super::permissions::can_write(Some(&role), domain.name());
    let mut state = load_state(device.data(), project)?;
    if state.paused {
        return Err(crate::error::AppError::coded(
            crate::error::ErrorKind::Failed,
            "sync.paused_on_device",
            "此设备上的项目同步已关闭。",
        )
        .into());
    }
    let mut outcome = Outcome::default();

    // The project's folders on this device.
    let mut roots: BTreeMap<Domain, PathBuf> = BTreeMap::new();
    let library_root = ensure_library(device, project, &info)?;
    outcome.library_root = Some(library_root.display().to_string());
    roots.insert(Domain::Library, library_root);
    roots.insert(
        Domain::Code,
        crate::research::project_root(device.storage, device.files, project)?,
    );
    roots.insert(
        Domain::Asset,
        device.data().join("note-assets").join(project),
    );
    roots.insert(
        Domain::Doc,
        crate::documents::docs::folder(device.data(), project)?,
    );
    // Older servers know neither; until they do, these folders stay on this device.
    if remote.supports("writing").await? {
        roots.insert(
            Domain::Writing,
            crate::research::writing_root(device.storage, device.files, project)?,
        );
        roots.insert(
            Domain::Workspace,
            crate::research::ai_root(device.storage, project)?,
        );
    }
    rebase_moved_roots(&mut state, &roots);

    // 1. Everything the server changed since this device last caught up.
    let mut remote_items: BTreeMap<String, Value> = BTreeMap::new();
    let mut cursor = state.since;
    loop {
        let page = remote.pull(project, cursor).await?;
        for entity in page.entities {
            let (Some(domain), Some(path)) = (
                entity["domain"].as_str().and_then(Domain::parse),
                entity["path"].as_str(),
            ) else {
                continue;
            };
            // The server checks paths too; a file must never land outside its folder even if
            // what comes back is not what that server would send.
            if domain.is_file() && !valid_path(path) {
                continue;
            }
            remote_items.insert(key(domain, path), entity);
        }
        if page.next_since <= cursor && page.has_more {
            return Err(crate::error::AppError::coded(
                crate::error::ErrorKind::Failed,
                "sync.invalid_cursor",
                "同步服务器返回的进度无效。",
            )
            .into());
        }
        cursor = cursor.max(page.next_since);
        if !page.has_more {
            break;
        }
    }
    outcome.pulled = remote_items.len();

    // 2. What is in the project's folders now (offload directory traversal & hashing off Tokio worker).
    let mut local: BTreeMap<String, Item> = local_records(&data, project);
    let scan_roots = roots.clone();
    let scan_entries = state.entries.clone();
    let (scanned, skipped) = tokio::task::spawn_blocking(move || -> Result<_, String> {
        let mut found = Vec::new();
        let mut skipped = 0usize;
        for (domain, root) in &scan_roots {
            for (rel, item) in scan(root, *domain, &scan_entries, &mut skipped)? {
                found.push((key(*domain, &rel), item));
            }
        }
        Ok((found, skipped))
    })
    .await
    .map_err(|error| {
        String::from(
            crate::error::AppError::coded(
                crate::error::ErrorKind::Failed,
                "sync.scan_failed",
                format!("本地同步扫描任务异常：{error}"),
            )
            .with_param("detail", error),
        )
    })??;
    outcome.skipped += skipped;
    for (item_key, item) in scanned {
        local.insert(item_key, item);
    }
    let code_busy = roots
        .get(&Domain::Code)
        .is_some_and(|root| crate::code::busy(root));

    // 3. Decide per item.
    // Files of a type with no folder this round are left alone: their earlier entries would
    // otherwise read as deleted here, and a download would have nowhere to go.
    let keys: BTreeSet<String> = local
        .keys()
        .chain(remote_items.keys())
        .chain(state.entries.keys())
        .filter(|key| {
            !matches!(split_key(key), Some((domain, _)) if domain.is_file() && !roots.contains_key(&domain))
        })
        .cloned()
        .collect();
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S-%f").to_string();
    let mut downloads: Vec<(String, Value)> = Vec::new();
    // Pages changed on both sides: this side's bytes, merged after the download.
    let mut doc_merges: Vec<(String, Vec<u8>)> = Vec::new();
    let mut records: Vec<RecordAction> = Vec::new();
    // Per record action: its record and the hash the scan saw (see `apply_guarded`).
    let mut record_guards: Vec<Option<(String, Option<String>)>> = Vec::new();
    // Remote record changes to apply: key, revision and change number.
    let mut record_keys: Vec<(String, u64, u64)> = Vec::new();
    let mut pushes: Vec<(String, u64)> = Vec::new();
    // Edits kept over a remote change already pulled: if the push does not go through,
    // that change is pulled again so the next push names the right revision.
    let mut kept_over: BTreeMap<String, u64> = BTreeMap::new();
    let conflicts_before = state.conflicts.len();
    let mut deferred_from: Option<u64> = None;
    for item_key in keys {
        let Some((domain, path)) = split_key(&item_key) else {
            continue;
        };
        let base = state.entries.get(&item_key);
        let base_revision = base.map_or(0, |entry| entry.revision);
        let here = local.get(&item_key);
        let newer = remote_items
            .get(&item_key)
            .filter(|entity| remote_revision(entity) > base_revision);
        let decision = plan(
            base.and_then(|entry| entry.hash.as_deref()),
            here.map(Item::hash),
            newer.map(remote_hash),
        );
        let defer = |entity: &Value, from: &mut Option<u64>| {
            let seq = entity["changeSeq"].as_u64().unwrap_or(1);
            *from = Some(from.map_or(seq, |current: u64| current.min(seq)));
        };
        match decision {
            Plan::Nothing => {}
            Plan::Push => {
                if can_push(domain) {
                    pushes.push((item_key.clone(), base_revision));
                }
            }
            Plan::KeepLocal => {
                if can_push(domain) {
                    let Some(entity) = newer else {
                        continue;
                    };
                    pushes.push((item_key.clone(), remote_revision(entity)));
                    kept_over.insert(item_key.clone(), entity["changeSeq"].as_u64().unwrap_or(1));
                }
            }
            Plan::Adopt => {
                let Some(entity) = newer else {
                    continue;
                };
                let revision = remote_revision(entity);
                let entry = here.map_or(
                    Entry {
                        revision,
                        ..Entry::default()
                    },
                    |item| item.entry(revision),
                );
                state.entries.insert(item_key.clone(), entry);
            }
            Plan::Apply | Plan::Conflict => {
                let Some(entity) = newer.cloned() else {
                    continue;
                };
                if domain == Domain::Code && code_busy {
                    defer(&entity, &mut deferred_from);
                    outcome.deferred += 1;
                    continue;
                }
                // Project details and experiments this device never synced (a new device's
                // defaults) follow the server; so does anything this member may not push.
                let conflict = decision == Plan::Conflict
                    && !(base.is_none() && matches!(domain, Domain::Project | Domain::Experiment))
                    && (domain.is_file() || can_push(domain));
                if domain.is_file() {
                    if conflict && domain == Domain::Doc {
                        if let Some(Item::File { path: file, .. }) = here {
                            match fs::read(file) {
                                Ok(bytes) => doc_merges.push((item_key.clone(), bytes)),
                                Err(_) => {
                                    defer(&entity, &mut deferred_from);
                                    outcome.deferred += 1;
                                    continue;
                                }
                            }
                        }
                    } else if conflict {
                        let root = &roots[&domain];
                        let copy = conflict_name(path, &device.device_id, &stamp);
                        let from = target(root, path);
                        let to = target(root, &copy);
                        if fs::rename(&from, &to).is_err() {
                            defer(&entity, &mut deferred_from);
                            outcome.deferred += 1;
                            continue;
                        }
                        state.conflicts.push(Conflict {
                            domain: domain.name().into(),
                            path: path.into(),
                            copy: copy.clone(),
                            at: capsio_core::workspace::now(),
                            local: None,
                        });
                        outcome.conflicts += 1;
                        // The copy is new here; push it this round.
                        if let Ok(meta) = fs::metadata(&to) {
                            if let Some(Item::File { hash, .. }) = here {
                                local.insert(
                                    key(domain, &copy),
                                    Item::File {
                                        path: to.clone(),
                                        hash: hash.clone(),
                                        size: meta.len(),
                                        modified: modified_ms(&meta),
                                    },
                                );
                                if can_push(domain) {
                                    pushes.push((key(domain, &copy), 0));
                                }
                            }
                        }
                    }
                    downloads.push((item_key.clone(), entity));
                } else {
                    let revision = remote_revision(&entity);
                    let guard = Some((item_key.clone(), here.map(|item| item.hash().to_string())));
                    if conflict {
                        let mut copy_id = String::new();
                        let local_snapshot = match here {
                            Some(Item::Record { content, .. }) => Some(content.clone()),
                            _ => None,
                        };
                        if let (Some(Item::Record { content, .. }), true) =
                            (here, matches!(domain, Domain::Record | Domain::Run))
                        {
                            let copy = conflict_record(domain, content, project);
                            copy_id = copy["id"].as_str().unwrap_or_default().to_string();
                            records.push(RecordAction::Copy {
                                domain,
                                content: copy,
                            });
                            record_guards.push(guard.clone());
                        }
                        state.conflicts.push(Conflict {
                            domain: domain.name().into(),
                            path: path.into(),
                            copy: copy_id,
                            at: capsio_core::workspace::now(),
                            local: local_snapshot,
                        });
                        outcome.conflicts += 1;
                    }
                    records.push(match remote_hash(&entity) {
                        None => RecordAction::Delete {
                            domain,
                            id: path.into(),
                        },
                        Some(_) => RecordAction::Put {
                            domain,
                            id: path.into(),
                            content: entity["content"].clone(),
                        },
                    });
                    record_guards.push(guard);
                    record_keys.push((
                        item_key.clone(),
                        revision,
                        entity["changeSeq"].as_u64().unwrap_or(1),
                    ));
                }
            }
        }
    }

    // 4. Apply remote file changes.
    let mut library_paths = Vec::new();
    for (item_key, entity) in downloads {
        let Some((domain, path)) = split_key(&item_key) else {
            continue;
        };
        let root = &roots[&domain];
        let file = target(root, path);
        let revision = remote_revision(&entity);
        // A conflict already moved the local file aside; otherwise make sure it
        // was not edited between the scan and now.
        if let Some(Item::File { size, modified, .. }) = local.get(&item_key) {
            if file.exists() && !untouched(&file, *size, *modified) {
                outcome.deferred += 1;
                let seq = entity["changeSeq"].as_u64().unwrap_or(1);
                deferred_from = Some(deferred_from.map_or(seq, |current| current.min(seq)));
                continue;
            }
        }
        let result = match (remote_hash(&entity), entity["blobId"].as_str()) {
            (None, _) => {
                let target_file = file.clone();
                tokio::task::spawn_blocking(move || match fs::remove_file(&target_file) {
                    Ok(()) => Ok(Entry {
                        revision,
                        ..Entry::default()
                    }),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Entry {
                        revision,
                        ..Entry::default()
                    }),
                    Err(error) => Err(error.to_string()),
                })
                .await
                .map_err(|error| error.to_string())
                .and_then(|res| res)
            }
            (Some(hash), Some(blob)) => match remote.download(blob).await {
                Ok(bytes) => {
                    let expected = hash.to_string();
                    let target_file = file.clone();
                    tokio::task::spawn_blocking(move || {
                        if format!("{:x}", Sha256::digest(&bytes)) != expected {
                            return Err("下载的文件内容校验失败。".into());
                        }
                        write_file_with_hash(&target_file, &bytes, Some(expected))
                            .map(|entry| Entry { revision, ..entry })
                    })
                    .await
                    .map_err(|error| error.to_string())
                    .and_then(|res| res)
                }
                Err(error) => Err(error),
            },
            (Some(_), None) => Err("同步记录缺少文件内容。".into()),
        };
        match result {
            Ok(entry) => {
                state.entries.insert(item_key.clone(), entry);
                outcome.applied += 1;
                outcome.changed.insert(domain.name());
                if domain == Domain::Library {
                    library_paths.push(file);
                }
            }
            Err(error) => {
                outcome.errors.push(format!("{path}：{error}"));
                let seq = entity["changeSeq"].as_u64().unwrap_or(1);
                deferred_from = Some(deferred_from.map_or(seq, |current| current.min(seq)));
            }
        }
    }
    if !library_paths.is_empty() {
        device.library.invalidate_fingerprints(&library_paths);
    }

    // 4b. Pages both sides changed: merge them block by block and send the result back.
    for (item_key, mine) in doc_merges {
        let Some((_, path)) = split_key(&item_key) else {
            continue;
        };
        let Some(revision) = state.entries.get(&item_key).map(|entry| entry.revision) else {
            continue;
        };
        let file = target(&roots[&Domain::Doc], path);
        let merged = match fs::read(&file) {
            // Deleted elsewhere: an edit made here wins over the deletion.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some((mine.clone(), 0)),
            Err(_) => None,
            Ok(theirs) => match (
                serde_json::from_slice::<Value>(&mine),
                serde_json::from_slice::<Value>(&theirs),
            ) {
                (Ok(local_page), Ok(remote_page)) => {
                    let base = doc_base(device.data(), project, path);
                    let (page, conflicts) =
                        crate::documents::docs::merge(base.as_ref(), &local_page, &remote_page);
                    serde_json::to_vec(&page)
                        .ok()
                        .map(|bytes| (bytes, conflicts))
                }
                // The server's copy is not a readable page; the one made here stays.
                (Ok(_), Err(_)) => Some((mine.clone(), 0)),
                _ => None,
            },
        };
        let Some((bytes, _conflicts)) = merged else {
            // This side's version is kept beside the sync data, so nothing typed here is lost.
            let folder = doc_conflict_dir(device.data(), project);
            let kept =
                folder.join(conflict_name(path, &device.device_id, &stamp).replace('/', "_"));
            outcome.errors.push(
                match fs::create_dir_all(&folder).and_then(|_| fs::write(&kept, &mine)) {
                    Ok(()) => format!(
                        "{path}：文档合并失败，保留了服务端版本；本机版本另存在 {}。",
                        kept.display()
                    ),
                    Err(error) => {
                        format!("{path}：文档合并失败，保留了服务端版本；本机版本另存失败：{error}")
                    }
                },
            );
            continue;
        };
        match write_file(&file, &bytes) {
            Ok(written) => {
                local.insert(
                    item_key.clone(),
                    Item::File {
                        path: file,
                        hash: written.hash.unwrap_or_default(),
                        size: written.size,
                        modified: written.modified,
                    },
                );
                outcome.changed.insert(Domain::Doc.name());
                if can_push(Domain::Doc) {
                    pushes.push((item_key, revision));
                }
            }
            Err(error) => outcome.errors.push(format!("{path}：{error}")),
        }
    }

    // 5. Apply remote record changes in one save.
    if !records.is_empty() {
        match apply_guarded(device.storage, project, &records, &record_guards) {
            Ok((saved, edited)) => {
                let now = local_records(&saved, project);
                for (item_key, revision, seq) in record_keys {
                    // Edited here during the sync: the edit stays, and the remote change is
                    // pulled again and decided afresh next time.
                    if edited.contains(&item_key) {
                        outcome.deferred += 1;
                        deferred_from = Some(deferred_from.map_or(seq, |current| current.min(seq)));
                        continue;
                    }
                    let entry = now.get(&item_key).map_or(
                        Entry {
                            revision,
                            ..Entry::default()
                        },
                        |item| item.entry(revision),
                    );
                    let Some((domain, _)) = split_key(&item_key) else {
                        continue;
                    };
                    outcome.changed.insert(domain.name());
                    state.entries.insert(item_key, entry);
                    outcome.applied += 1;
                }
                // Conflicts noted this round for those records did not happen.
                if !edited.is_empty() {
                    let before = state.conflicts.len();
                    let mut index = 0;
                    state.conflicts.retain(|conflict| {
                        index += 1;
                        index <= conflicts_before
                            || !Domain::parse(&conflict.domain)
                                .is_some_and(|domain| edited.contains(&key(domain, &conflict.path)))
                    });
                    outcome.conflicts = outcome
                        .conflicts
                        .saturating_sub(before - state.conflicts.len());
                }
                // Conflict copies are new records; push them with the rest.
                for (item_key, item) in &now {
                    if !local.contains_key(item_key) && !state.entries.contains_key(item_key) {
                        let Some((domain, _)) = split_key(item_key) else {
                            continue;
                        };
                        if can_push(domain) {
                            pushes.push((item_key.clone(), 0));
                        }
                        local.insert(item_key.clone(), item.clone());
                    }
                }
            }
            Err(error) => {
                outcome.errors.push(error);
                deferred_from = Some(state.since + 1);
            }
        }
    }

    // 6. Push local changes: upload new file content first, then the records.
    let mut changes: Vec<(String, Value, Option<Item>)> = Vec::new();
    for (item_key, base_revision) in pushes {
        let Some((domain, path)) = split_key(&item_key) else {
            continue;
        };
        let mut item = local.get(&item_key).cloned();
        let retry = |from: &mut Option<u64>| {
            if let Some(&seq) = kept_over.get(&item_key) {
                *from = Some(from.map_or(seq, |current| current.min(seq)));
            }
        };
        let change = match &mut item {
            None => {
                json!({"domain": domain.name(), "path": path, "baseRevision": base_revision, "deleted": true})
            }
            Some(Item::Record { hash, content }) => json!({
                "domain": domain.name(), "path": path, "baseRevision": base_revision,
                "hash": hash, "content": content,
            }),
            Some(Item::File {
                path: file,
                hash,
                size,
                ..
            }) => {
                let source_file = file.clone();
                let read_result = tokio::task::spawn_blocking(move || {
                    let bytes = fs::read(&source_file).map_err(|error| error.to_string())?;
                    let digest = format!("{:x}", Sha256::digest(&bytes));
                    Ok::<_, String>((bytes, digest))
                })
                .await
                .map_err(|error| error.to_string())
                .and_then(|res| res);
                let (bytes, digest) = match read_result {
                    Ok(pair) => pair,
                    Err(error) => {
                        outcome.errors.push(format!("{path}：{error}"));
                        retry(&mut deferred_from);
                        continue;
                    }
                };
                // Describe the bytes that are sent, even if the file changed since the scan.
                *hash = digest;
                *size = bytes.len() as u64;
                match remote
                    .upload(project, bytes, hash, super::content_type_for_path(path))
                    .await
                {
                    Ok(blob) => json!({
                        "domain": domain.name(), "path": path, "baseRevision": base_revision,
                        "hash": hash, "size": size, "blobId": blob,
                    }),
                    Err(error) => {
                        outcome.errors.push(format!("{path}：{error}"));
                        retry(&mut deferred_from);
                        continue;
                    }
                }
            }
        };
        changes.push((item_key, change, item));
    }
    let mut batch: Vec<(String, Value, Option<Item>)> = Vec::new();
    let mut batch_bytes = 0;
    let mut sent = changes.into_iter().peekable();
    while let Some(next) = sent.next() {
        batch_bytes += next.1.to_string().len();
        batch.push(next);
        let full =
            batch.len() >= PUSH_BATCH || batch_bytes >= PUSH_BATCH_BYTES || sent.peek().is_none();
        if !full {
            continue;
        }
        let payload: Vec<Value> = batch.iter().map(|(_, change, _)| change.clone()).collect();
        let result = remote.push(project, &device.device_id, payload).await?;
        for accepted in result["accepted"].as_array().into_iter().flatten() {
            let (Some(domain), Some(path)) = (
                accepted["domain"].as_str().and_then(Domain::parse),
                accepted["path"].as_str(),
            ) else {
                continue;
            };
            let item_key = key(domain, path);
            let revision = accepted["revision"].as_u64().unwrap_or(0);
            let item = batch
                .iter()
                .find(|(candidate, _, _)| *candidate == item_key)
                .and_then(|(_, _, item)| item.clone());
            let entry = item.map_or(
                Entry {
                    revision,
                    ..Entry::default()
                },
                |item| item.entry(revision),
            );
            state.entries.insert(item_key, entry);
            outcome.pushed += 1;
        }
        for rejected in result["rejected"].as_array().into_iter().flatten() {
            // An edit kept over a pulled change needs that change again to be pushed right.
            let kept = rejected["domain"]
                .as_str()
                .and_then(Domain::parse)
                .zip(rejected["path"].as_str())
                .and_then(|(domain, path)| kept_over.get(&key(domain, path)));
            if let Some(&seq) = kept {
                deferred_from = Some(deferred_from.map_or(seq, |current| current.min(seq)));
            }
            // A conflict means someone pushed first; the next sync merges it.
            if rejected["conflict"] != true {
                outcome.errors.push(format!(
                    "{}：{}",
                    rejected["path"].as_str().unwrap_or_default(),
                    rejected["message"]
                        .as_str()
                        .unwrap_or("服务器拒绝了这项修改。")
                ));
            }
        }
        batch.clear();
        batch_bytes = 0;
    }

    // 7. Remember how far this device got; unapplied changes are pulled again.
    state.since = match deferred_from {
        Some(seq) => seq.saturating_sub(1).max(state.since),
        None => cursor,
    };

    outcome.last_sync_at = capsio_core::workspace::now();
    state.last_sync_at = Some(outcome.last_sync_at.clone());
    state.last_error = outcome.errors.first().cloned();
    state.skipped = outcome.skipped;
    state.deferred = outcome.deferred;
    for (domain, root) in &roots {
        if root.exists() {
            state.roots.insert(domain.name().to_string(), root_id(root));
        }
    }
    let data_dir = device.data().to_path_buf();
    let project_id = project.to_string();
    let doc_root = roots[&Domain::Doc].clone();
    tokio::task::spawn_blocking(move || {
        keep_doc_bases(&data_dir, &project_id, &doc_root, &state);
        save_state(&data_dir, &project_id, &state)
    })
    .await
    .map_err(|error| format!("保存同步状态失败：{error}"))??;
    Ok(outcome)
}

// ---------- Document bases ----------
// The last version of each page this device agreed on with the server, for three-way merges.
fn doc_base_dir(data: &Path, project: &str) -> PathBuf {
    data.join("collaboration").join("doc-base").join(project)
}
/// This device's version of a page that could not be merged, outside the synced folders.
fn doc_conflict_dir(data: &Path, project: &str) -> PathBuf {
    data.join("collaboration")
        .join("doc-conflicts")
        .join(project)
}
fn doc_base(data: &Path, project: &str, path: &str) -> Option<Value> {
    if !valid_path(path) || path.contains('/') {
        return None;
    }
    let bytes = fs::read(doc_base_dir(data, project).join(path)).ok()?;
    serde_json::from_slice(&bytes).ok()
}
/// Copies every page whose content matches what the server has as the new base.
fn keep_doc_bases(data: &Path, project: &str, root: &Path, state: &ProjectSync) {
    let dir = doc_base_dir(data, project);
    for (item_key, entry) in &state.entries {
        let Some((Domain::Doc, path)) = split_key(item_key) else {
            continue;
        };
        if path.contains('/') || !valid_path(path) {
            continue;
        }
        let base = dir.join(path);
        let Some(hash) = &entry.hash else {
            let _ = fs::remove_file(&base);
            continue;
        };
        let same = |file: &Path| {
            fs::read(file).is_ok_and(|bytes| format!("{:x}", Sha256::digest(&bytes)) == *hash)
        };
        let current = target(root, path);
        if !same(&base) && same(&current) {
            let _ = fs::create_dir_all(&dir);
            let _ = fs::copy(&current, &base);
        }
    }
}

#[cfg(test)]
pub(crate) mod memory {
    //! The sync rules of `server/src/sync.mjs`, in memory, for device tests.
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::{collections::BTreeMap, sync::Mutex};

    #[derive(Default)]
    pub(crate) struct Server {
        inner: Mutex<Inner>,
    }

    #[derive(Default)]
    struct Inner {
        seq: BTreeMap<String, u64>,
        entities: BTreeMap<(String, String, String), Value>,
        blobs: BTreeMap<String, Vec<u8>>,
    }

    impl Server {
        pub(crate) fn pull(&self, project: &str, since: u64) -> super::Page {
            let inner = self.inner.lock().unwrap();
            let mut rows: Vec<Value> = inner
                .entities
                .iter()
                .filter(|((p, _, _), row)| {
                    p == project && row["changeSeq"].as_u64().unwrap() > since
                })
                .map(|(_, row)| row.clone())
                .collect();
            rows.sort_by_key(|row| row["changeSeq"].as_u64().unwrap());
            let next_since = rows
                .last()
                .map_or(since, |row| row["changeSeq"].as_u64().unwrap());
            super::Page {
                entities: rows,
                next_since,
                has_more: false,
            }
        }

        pub(crate) fn push(&self, project: &str, device: &str, changes: &[Value]) -> Value {
            let mut inner = self.inner.lock().unwrap();
            let mut seq = inner.seq.get(project).copied().unwrap_or(0);
            let (mut accepted, mut rejected) = (vec![], vec![]);
            for change in changes {
                let domain = change["domain"].as_str().unwrap().to_string();
                let path = change["path"].as_str().unwrap().to_string();
                let id = (project.to_string(), domain.clone(), path.clone());
                let deleted = change["deleted"] == true;
                let current = inner.entities.get(&id).cloned();
                let revision = current
                    .as_ref()
                    .map_or(0, |row| row["revision"].as_u64().unwrap());
                if let Some(row) = &current {
                    let same = (row["deleted"] == true) == deleted
                        && (deleted || row["hash"] == change["hash"]);
                    if same {
                        accepted
                            .push(json!({"domain": domain, "path": path, "revision": revision}));
                        continue;
                    }
                }
                if current.is_none() && deleted {
                    accepted.push(json!({"domain": domain, "path": path, "revision": 0}));
                    continue;
                }
                if change["baseRevision"].as_u64() != Some(revision) {
                    rejected.push(json!({"domain": domain, "path": path, "conflict": true, "serverRevision": revision}));
                    continue;
                }
                seq += 1;
                inner.entities.insert(
                    id,
                    json!({
                        "domain": domain, "path": path, "revision": revision + 1, "changeSeq": seq,
                        "deleted": deleted,
                        "hash": if deleted { Value::Null } else { change["hash"].clone() },
                        "size": change["size"], "blobId": if deleted { Value::Null } else { change["blobId"].clone() },
                        "content": if deleted { Value::Null } else { change["content"].clone() },
                        "deviceId": device,
                    }),
                );
                accepted.push(json!({"domain": domain, "path": path, "revision": revision + 1, "changeSeq": seq}));
            }
            inner.seq.insert(project.into(), seq);
            json!({"accepted": accepted, "rejected": rejected, "changeSeq": seq})
        }

        pub(crate) fn upload(&self, bytes: Vec<u8>) -> String {
            let id = format!("{:x}", Sha256::digest(&bytes));
            self.inner.lock().unwrap().blobs.insert(id.clone(), bytes);
            id
        }

        pub(crate) fn download(&self, blob: &str) -> Result<Vec<u8>, String> {
            self.inner
                .lock()
                .unwrap()
                .blobs
                .get(blob)
                .cloned()
                .ok_or_else(|| "文件不存在。".into())
        }

        pub(crate) fn entity(&self, project: &str, domain: &str, path: &str) -> Option<Value> {
            self.inner
                .lock()
                .unwrap()
                .entities
                .get(&(project.into(), domain.into(), path.into()))
                .cloned()
        }
    }
}

#[cfg(test)]
mod tests;
