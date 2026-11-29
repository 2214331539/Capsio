//! What to do with one item, from its last synced, local and remote versions.

use super::*;

/// A file or record as it is on this device now.
#[derive(Clone, Debug)]
pub(super) enum Item {
    File {
        path: PathBuf,
        hash: String,
        size: u64,
        modified: i64,
    },
    Record {
        hash: String,
        content: Value,
    },
}

impl Item {
    pub(super) fn hash(&self) -> &str {
        match self {
            Item::File { hash, .. } | Item::Record { hash, .. } => hash,
        }
    }
    pub(super) fn entry(&self, revision: u64) -> Entry {
        match self {
            Item::File {
                hash,
                size,
                modified,
                ..
            } => Entry {
                revision,
                hash: Some(hash.clone()),
                size: *size,
                modified: *modified,
            },
            Item::Record { hash, .. } => Entry {
                revision,
                hash: Some(hash.clone()),
                ..Entry::default()
            },
        }
    }
}

/// What to do with one item, from the hashes at the last sync, here and remotely.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Plan {
    Nothing,
    /// Only this device changed it.
    Push,
    /// Only the server changed it, or this device deleted what the server edited.
    Apply,
    /// Both sides made the same change.
    Adopt,
    /// Both sides edited it differently.
    Conflict,
    /// The server deleted what this device edited; keep the edit.
    KeepLocal,
}

/// `remote` is `None` when the server has nothing newer, `Some(None)` for a deletion.
pub(super) fn plan(base: Option<&str>, local: Option<&str>, remote: Option<Option<&str>>) -> Plan {
    let local_changed = base != local;
    let Some(remote) = remote else {
        return if local_changed {
            Plan::Push
        } else {
            Plan::Nothing
        };
    };
    if !local_changed {
        return Plan::Apply;
    }
    if local == remote {
        return Plan::Adopt;
    }
    match (local, remote) {
        (Some(_), Some(_)) => Plan::Conflict,
        (Some(_), None) => Plan::KeepLocal,
        _ => Plan::Apply,
    }
}
