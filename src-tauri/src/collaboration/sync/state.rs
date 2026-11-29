//! What a device remembers about each project between syncs, and the lock that keeps two syncs of a project apart.

use super::*;

/// What this device last agreed with the server about one file or record.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Entry {
    pub revision: u64,
    /// `None` once the item is deleted everywhere.
    pub hash: Option<String>,
    pub size: u64,
    /// File modification time in milliseconds, to skip rehashing unchanged files.
    pub modified: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conflict {
    pub domain: String,
    pub path: String,
    /// Where this device's version was kept, or empty when the remote one won.
    pub copy: String,
    pub at: String,
    /// Older entries have no local snapshot; never guess which record was its copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ProjectSync {
    pub paused: bool,
    pub skipped: usize,
    pub deferred: usize,
    /// Server change number this device has fully processed.
    pub since: u64,
    pub entries: BTreeMap<String, Entry>,
    pub conflicts: Vec<Conflict>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    /// The folder each file domain was synced from, so a new folder is not read as deletions.
    pub roots: BTreeMap<String, String>,
}

pub(super) fn state_path(data: &Path, project: &str) -> PathBuf {
    data.join("collaboration")
        .join("projects")
        .join(format!("{project}.json"))
}

pub(crate) fn load_state(data: &Path, project: &str) -> Result<ProjectSync, String> {
    match fs::read(state_path(data, project)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "项目同步记录格式无效。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ProjectSync::default()),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn save_state(data: &Path, project: &str, state: &ProjectSync) -> Result<(), String> {
    let path = state_path(data, project);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?;
    capsio_core::storage::write_atomic_bytes(&path, &bytes)
}

/// A folder that changed since the last sync is a new place: forget what was tracked there
/// and pull everything again, so the old folder's files are downloaded or adopted instead
/// of being pushed as deletions.
pub(super) fn rebase_moved_roots(state: &mut ProjectSync, roots: &BTreeMap<Domain, PathBuf>) {
    for (domain, root) in roots {
        // A missing folder is handled as unavailable, never as a move.
        if !root.exists() {
            continue;
        }
        let now = root_id(root);
        if state
            .roots
            .get(domain.name())
            .is_some_and(|before| *before != now)
        {
            state
                .entries
                .retain(|item, _| split_key(item).is_none_or(|(d, _)| d != *domain));
            state.since = 0;
        }
    }
}

/// The same folder may be reported with or without the `\\?\` prefix; compare the real one.
pub(super) fn root_id(root: &Path) -> String {
    fs::canonicalize(root)
        .unwrap_or_else(|_| root.to_path_buf())
        .display()
        .to_string()
}

/// Keep the failure where the settings page can show it.
pub(crate) fn record_error(data: &Path, project: &str, error: &str) {
    if let Ok(mut state) = load_state(data, project) {
        state.last_error = Some(error.into());
        let _ = save_state(data, project, &state);
    }
}

/// Projects being synced right now; a second request for one returns at once.
pub(super) fn running() -> &'static Mutex<HashSet<String>> {
    static RUNNING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    RUNNING.get_or_init(Default::default)
}

pub(crate) struct Running(String);

impl Running {
    pub(crate) fn contains(project: &str) -> bool {
        running().lock().is_ok_and(|set| set.contains(project))
    }
    pub(crate) fn start(project: &str) -> Result<Self, String> {
        let mut set = running().lock().map_err(|error| error.to_string())?;
        if !set.insert(project.into()) {
            return Err("正在同步，请稍候。".into());
        }
        Ok(Self(project.into()))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut set) = running().lock() {
            set.remove(&self.0);
        }
    }
}
