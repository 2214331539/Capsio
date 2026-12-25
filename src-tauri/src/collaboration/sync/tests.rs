//! In-memory server test suite for multi-device project synchronization.
use super::*;
use capsio_core::workspace;

const PROJECT: &str = "project-shared-01";

#[tokio::test]
async fn empty_files_upload_with_a_content_length() {
    use std::io::{BufRead, BufReader, Write};
    // Answers like OSS: an upload without Content-Length is refused with 411.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut headers = Vec::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                break;
            }
            headers.push(line.trim().to_ascii_lowercase());
        }
        let status = if headers.iter().any(|header| header == "content-length: 0") {
            "200 OK"
        } else {
            "411 Length Required"
        };
        write!(
            &stream,
            "HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        )
        .unwrap();
        headers
    });
    put_blob(
        &format!("http://{address}/blob"),
        bytes::Bytes::new(),
        "text/x-python",
    )
    .await
    .unwrap();
    assert!(server.join().unwrap()[0].starts_with("put /blob"));
}

#[test]
fn classifies_transient_oss_transfer_errors() {
    assert!(remote::is_transient_transfer_error(
        "OSS 上传失败（HTTP 403 Forbidden）。"
    ));
    assert!(remote::is_transient_transfer_error(
        "OSS 上传失败（HTTP 503 Service Unavailable）。"
    ));
    assert!(remote::is_transient_transfer_error(
        "CAPSIO_ERR:{\"code\":\"sync.oss_upload_failed\",\"params\":{\"detail\":\"timed out\"}}"
    ));
    assert!(!remote::is_transient_transfer_error(
        "协作文件超过 200 MiB 限制。"
    ));
    assert!(!remote::is_transient_transfer_error(
        "文件路径不能包含符号链接或目录联接。"
    ));
}

/// One simulated device: its own data folder, documents folder and stores.
struct Machine {
    _temp: tempfile::TempDir,
    storage: Storage,
    files: ResearchFiles,
    library: LocalLibrary,
    documents: PathBuf,
    id: String,
}

impl Machine {
    fn new(id: &str, role: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let storage = Storage::open(temp.path().join("CapsioData/workspace")).unwrap();
        let files = ResearchFiles::new(storage.directory().to_path_buf());
        let library = LocalLibrary::new(storage.directory().to_path_buf());
        let documents = temp.path().join("Documents");
        let mut data = workspace::empty();
        let now = workspace::now();
        data["projects"] = json!([{
            "id": PROJECT, "name": "Shared study", "question": "Why?", "createdAt": now,
            "updatedAt": now, "collaborationRole": role,
        }]);
        data["revision"] = json!(1);
        storage.save(data, 0).unwrap();
        Self {
            _temp: temp,
            storage,
            files,
            library,
            documents,
            id: id.into(),
        }
    }

    fn device(&self) -> Device<'_> {
        Device {
            storage: &self.storage,
            files: &self.files,
            library: &self.library,
            device_id: self.id.clone(),
            documents: self.documents.clone(),
        }
    }

    async fn sync(&self, server: &memory::Server) -> Outcome {
        sync(&self.device(), &Remote::Memory(server), PROJECT)
            .await
            .unwrap()
    }

    fn library_root(&self) -> PathBuf {
        self.library.root(PROJECT).unwrap().expect("library folder")
    }

    fn code_root(&self) -> PathBuf {
        crate::research::project_root(&self.storage, &self.files, PROJECT).unwrap()
    }

    fn edit(&self, change: impl FnOnce(&mut Value)) {
        let mut data = self.storage.load().unwrap().unwrap();
        let revision = data["revision"].as_u64().unwrap();
        change(&mut data);
        data["revision"] = json!(revision + 1);
        self.storage.save(data, revision).unwrap();
    }

    fn records(&self) -> Vec<Value> {
        self.storage.load().unwrap().unwrap()["records"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }
}

fn note(id: &str, title: &str, body: &str) -> Value {
    let now = workspace::now();
    json!({"id": id, "project": PROJECT, "type": "note", "title": title, "body": body,
               "status": "draft", "createdAt": now, "updatedAt": now})
}

fn write(path: PathBuf, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
    // Make the next scan see a different modification time.
    std::thread::sleep(std::time::Duration::from_millis(20));
}

#[tokio::test]
async fn conflict_choices_roundtrip_without_losing_the_selected_version() {
    use resolution::{Choice, ConflictKey};
    for choice in [Choice::Local, Choice::Remote, Choice::Both] {
        let server = memory::Server::default();
        let a = Machine::new("a", "owner");
        let b = Machine::new("b", "editor");
        a.edit(|data| data["records"] = json!([note("n", "Title", "base")]));
        a.sync(&server).await;
        write(a.library_root().join("note.md"), "base");
        a.sync(&server).await;
        b.sync(&server).await;
        // A fresh device can have a seeded default experiment; settle that initial metadata separately.
        for conflict in load_state(b.storage.directory(), PROJECT)
            .unwrap()
            .conflicts
        {
            let key = ConflictKey {
                domain: conflict.domain,
                path: conflict.path,
                at: conflict.at,
            };
            let preview = resolution::preview(&b.device(), PROJECT, &key).unwrap();
            resolution::resolve(&b.device(), PROJECT, &key, &preview.token, Choice::Remote)
                .unwrap();
        }
        a.edit(|data| data["records"][0]["body"] = json!("remote"));
        b.edit(|data| data["records"][0]["body"] = json!("local"));
        write(a.library_root().join("note.md"), "remote text");
        write(b.library_root().join("note.md"), "local text");
        a.sync(&server).await;
        b.sync(&server).await;
        let state = load_state(b.storage.directory(), PROJECT).unwrap();
        assert_eq!(state.conflicts.len(), 2);
        for conflict in &state.conflicts {
            assert!(!conflict.copy.is_empty());
            let key = ConflictKey {
                domain: conflict.domain.clone(),
                path: conflict.path.clone(),
                at: conflict.at.clone(),
            };
            let preview = resolution::preview(&b.device(), PROJECT, &key).unwrap();
            resolution::resolve(&b.device(), PROJECT, &key, &preview.token, choice).unwrap();
        }
        assert!(load_state(b.storage.directory(), PROJECT)
            .unwrap()
            .conflicts
            .is_empty());
        let expected = if matches!(choice, Choice::Local) {
            "local"
        } else {
            "remote"
        };
        assert_eq!(
            b.records().iter().find(|r| r["id"] == "n").unwrap()["body"],
            expected
        );
        assert_eq!(
            fs::read_to_string(b.library_root().join("note.md")).unwrap(),
            format!("{expected} text")
        );
        assert_eq!(
            b.records().len(),
            if matches!(choice, Choice::Both) { 2 } else { 1 }
        );
        b.sync(&server).await;
        a.sync(&server).await;
        assert_eq!(
            a.records().iter().find(|r| r["id"] == "n").unwrap()["body"],
            expected
        );
    }
}

#[tokio::test]
async fn resolution_rejects_stale_preview_and_viewer_edits_and_sync_can_pause() {
    use resolution::{Choice, ConflictKey};
    let server = memory::Server::default();
    let machine = Machine::new("a", "owner");
    machine.sync(&server).await;
    write(machine.library_root().join("note.md"), "remote");
    write(machine.library_root().join("copy.md"), "local");
    let conflict = Conflict {
        domain: "library".into(),
        path: "note.md".into(),
        copy: "copy.md".into(),
        at: "now".into(),
        local: None,
    };
    let mut state = load_state(machine.storage.directory(), PROJECT).unwrap();
    state.conflicts.push(conflict);
    save_state(machine.storage.directory(), PROJECT, &state).unwrap();
    let key = ConflictKey {
        domain: "library".into(),
        path: "note.md".into(),
        at: "now".into(),
    };
    let preview = resolution::preview(&machine.device(), PROJECT, &key).unwrap();
    write(machine.library_root().join("note.md"), "newer edit");
    assert!(resolution::resolve(
        &machine.device(),
        PROJECT,
        &key,
        &preview.token,
        Choice::Local
    )
    .unwrap_err()
    .contains("已变化"));
    assert_eq!(
        fs::read_to_string(machine.library_root().join("note.md")).unwrap(),
        "newer edit"
    );
    let preview = resolution::preview(&machine.device(), PROJECT, &key).unwrap();
    machine.edit(|data| data["projects"][0]["collaborationRole"] = json!("viewer"));
    // A viewer may not keep its own version, but may always take the server's.
    assert!(resolution::resolve(
        &machine.device(),
        PROJECT,
        &key,
        &preview.token,
        Choice::Local
    )
    .is_err());
    resolution::resolve(
        &machine.device(),
        PROJECT,
        &key,
        &preview.token,
        Choice::Remote,
    )
    .unwrap();
    resolution::set_paused(machine.storage.directory(), PROJECT, true).unwrap();
    assert!(sync(&machine.device(), &Remote::Memory(&server), PROJECT)
        .await
        .unwrap_err()
        .contains("已关闭"));
    resolution::set_paused(machine.storage.directory(), PROJECT, false).unwrap();
    machine.sync(&server).await;
}

#[test]
fn an_unavailable_synced_directory_never_looks_like_an_empty_directory() {
    let temp = tempfile::tempdir().unwrap();
    let missing = temp.path().join("unmounted");
    let mut known = BTreeMap::new();
    known.insert(
        key(Domain::Library, "paper.pdf"),
        Entry {
            hash: Some("old".into()),
            ..Entry::default()
        },
    );
    assert!(scan(&missing, Domain::Library, &known, &mut 0)
        .unwrap_err()
        .contains("避免误删"));
    assert!(scan(&missing, Domain::Asset, &known, &mut 0)
        .unwrap()
        .is_empty());
}

#[test]
fn a_moved_folder_is_rebased_instead_of_deleted() {
    let mut state = ProjectSync {
        since: 42,
        ..ProjectSync::default()
    };
    for item in ["library/a.pdf", "code/train.py", "record/n1"] {
        state.entries.insert(item.into(), Entry::default());
    }
    let temp = tempfile::tempdir().unwrap();
    for name in ["old", "new", "code"] {
        fs::create_dir(temp.path().join(name)).unwrap();
    }
    state
        .roots
        .insert("library".into(), root_id(&temp.path().join("old")));
    state
        .roots
        .insert("code".into(), root_id(&temp.path().join("code")));
    let mut roots = BTreeMap::new();
    roots.insert(Domain::Library, temp.path().join("old"));
    roots.insert(Domain::Code, temp.path().join("code"));
    // Missing folders are unavailable, not moved.
    roots.insert(Domain::Asset, temp.path().join("not-yet"));
    rebase_moved_roots(&mut state, &roots);
    assert_eq!(state.since, 42);
    assert_eq!(state.entries.len(), 3);

    roots.insert(Domain::Library, temp.path().join("new"));
    rebase_moved_roots(&mut state, &roots);
    assert_eq!(state.since, 0);
    assert!(!state.entries.contains_key("library/a.pdf"));
    assert!(state.entries.contains_key("code/train.py"));
    assert!(state.entries.contains_key("record/n1"));
}

#[test]
fn plans_follow_the_last_synced_hash() {
    assert_eq!(plan(Some("a"), Some("a"), None), Plan::Nothing);
    assert_eq!(plan(Some("a"), Some("b"), None), Plan::Push);
    assert_eq!(plan(None, Some("b"), None), Plan::Push);
    assert_eq!(plan(Some("a"), None, None), Plan::Push);
    assert_eq!(plan(None, None, None), Plan::Nothing);
    assert_eq!(plan(Some("a"), Some("a"), Some(Some("c"))), Plan::Apply);
    assert_eq!(plan(Some("a"), Some("a"), Some(None)), Plan::Apply);
    assert_eq!(plan(Some("a"), Some("c"), Some(Some("c"))), Plan::Adopt);
    assert_eq!(plan(Some("a"), Some("b"), Some(Some("c"))), Plan::Conflict);
    assert_eq!(plan(None, Some("b"), Some(Some("c"))), Plan::Conflict);
    assert_eq!(plan(Some("a"), Some("b"), Some(None)), Plan::KeepLocal);
    assert_eq!(plan(Some("a"), None, Some(Some("c"))), Plan::Apply);
    assert_eq!(plan(Some("a"), None, Some(None)), Plan::Adopt);
}

#[test]
fn only_project_content_takes_part() {
    assert!(include(Domain::Library, "papers/a.pdf", "a.pdf", false));
    assert!(include(
        Domain::Library,
        "papers/a.notes.md",
        "a.notes.md",
        false
    ));
    assert!(include(Domain::Library, ".scientify", ".scientify", true));
    assert!(include(
        Domain::Library,
        ".scientify/note-assets",
        "note-assets",
        true
    ));
    assert!(include(
        Domain::Library,
        ".scientify/note-assets/x.png",
        "x.png",
        false
    ));
    assert!(include(
        Domain::Library,
        ".scientify/papers",
        "papers",
        true
    ));
    assert!(include(
        Domain::Library,
        ".scientify/papers/ab12.json",
        "ab12.json",
        false
    ));
    // Full-text translations and each device's claims on the papers it translates.
    for (path, name) in [
        (".scientify/translations/ab12.pdf", "ab12.pdf"),
        (
            ".scientify/translations/device-1.claims.json",
            "device-1.claims.json",
        ),
    ] {
        assert!(include(Domain::Library, path, name, false));
    }
    assert!(!include(
        Domain::Library,
        ".scientify/translations/device-1.claims.partial",
        "device-1.claims.partial",
        false
    ));
    assert!(!include(
        Domain::Library,
        ".scientify/library.json",
        "library.json",
        false
    ));
    assert!(!include(
        Domain::Library,
        ".scientify/operation.json",
        "operation.json",
        false
    ));
    assert!(!include(Domain::Library, "a/.hidden", ".hidden", false));
    assert!(!include(
        Domain::Library,
        "~$draft.docx",
        "~$draft.docx",
        false
    ));
    assert!(include(Domain::Code, "src/train.py", "train.py", false));
    assert!(include(Domain::Code, ".github", ".github", true));
    for skipped in [".git", ".venv", "venv", "__pycache__", "node_modules"] {
        assert!(!include(Domain::Code, skipped, skipped, true));
    }
    assert!(!include(Domain::Code, "a.pyc", "a.pyc", false));
    assert!(!include(Domain::Code, "data/x:y.csv", "x:y.csv", false));
    assert!(!include(Domain::Code, " lead.py", " lead.py", false));
}

#[test]
fn manuscripts_follow_the_project_and_older_devices_do_not_drop_them() {
    let project = json!({"id": PROJECT, "name": "P", "question": "q", "path": "D:/local",
            "manuscripts": [{"id": "m", "folder": "paper", "main": "main.tex"}],
            "manuscriptsDismissed": ["old"]});
    let meta = project_meta(&project);
    assert_eq!(meta["manuscripts"][0]["folder"], "paper");
    assert_eq!(meta["manuscriptsDismissed"], json!(["old"]));
    assert!(meta.get("path").is_none());

    let mut data = json!({"projects": [project]});
    // Project info from a version that does not know about manuscripts.
    let older = json!({"name": "Renamed", "question": "q"});
    apply_action(
        &mut data,
        PROJECT,
        &RecordAction::Put {
            domain: Domain::Project,
            id: "meta".into(),
            content: older,
        },
    )
    .unwrap();
    assert_eq!(data["projects"][0]["name"], "Renamed");
    assert_eq!(data["projects"][0]["manuscripts"][0]["id"], "m");
    assert_eq!(data["projects"][0]["manuscriptsDismissed"], json!(["old"]));

    let newer = json!({"name": "Renamed", "manuscripts": []});
    apply_action(
        &mut data,
        PROJECT,
        &RecordAction::Put {
            domain: Domain::Project,
            id: "meta".into(),
            content: newer,
        },
    )
    .unwrap();
    assert_eq!(data["projects"][0]["manuscripts"], json!([]));
    assert!(data["projects"][0].get("question").is_none());
}

#[test]
fn a_record_edited_since_the_scan_keeps_the_edit() {
    let machine = Machine::new("device-a", "owner");
    machine.edit(|data| data["records"] = json!([note("n1", "Plan", "first")]));
    let item_key = key(Domain::Record, "n1");
    let hash_now = || {
        local_records(&machine.storage.load().unwrap().unwrap(), PROJECT)[&item_key]
            .hash()
            .to_string()
    };
    let scanned = hash_now();
    machine.edit(|data| data["records"][0]["body"] = json!("typed meanwhile"));
    let incoming = [RecordAction::Put {
        domain: Domain::Record,
        id: "n1".into(),
        content: note("n1", "Plan", "from the server"),
    }];
    let (_, edited) = apply_guarded(
        &machine.storage,
        PROJECT,
        &incoming,
        &[Some((item_key.clone(), Some(scanned)))],
    )
    .unwrap();
    assert!(edited.contains(&item_key));
    assert_eq!(machine.records()[0]["body"], "typed meanwhile");
    let (_, edited) = apply_guarded(
        &machine.storage,
        PROJECT,
        &incoming,
        &[Some((item_key.clone(), Some(hash_now())))],
    )
    .unwrap();
    assert!(edited.is_empty());
    assert_eq!(machine.records()[0]["body"], "from the server");
}

#[test]
fn record_hashes_ignore_key_order() {
    let left = json!({"b": 1, "a": {"y": [1, {"d": 2, "c": 3}], "x": "s"}});
    let right = json!({"a": {"x": "s", "y": [1, {"c": 3, "d": 2}]}, "b": 1});
    assert_eq!(record_hash(&left), record_hash(&right));
    assert_ne!(record_hash(&left), record_hash(&json!({"b": 2})));
}

#[test]
fn conflict_copies_stay_next_to_the_original() {
    assert_eq!(
        conflict_name("notes/a.notes.md", "abcdef123", "20261102-0930"),
        "notes/a.notes (冲突副本 abcdef 20261102-0930).md"
    );
    assert_eq!(
        conflict_name("README", "dev", "t"),
        "README (冲突副本 dev t)"
    );
}

#[tokio::test]
async fn two_devices_editing_one_document_keep_both_edits() {
    let server = memory::Server::default();
    let a = Machine::new("a", "owner");
    let b = Machine::new("b", "owner");
    let page = |blocks: &[(&str, &str)]| {
        json!({"schema": 1, "id": "page-1", "title": "组会", "parent": null, "order": "V",
                "createdAt": "", "updatedAt": "", "blocks": blocks.iter().map(|(id, text)|
                    json!({"id": id, "type": "paragraph", "content": [{"text": text}]})).collect::<Vec<_>>()})
            .to_string()
    };
    let texts = |dir: &Path| -> Vec<String> {
        let page: Value =
            serde_json::from_slice(&fs::read(dir.join("page-1.json")).unwrap()).unwrap();
        page["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|block| block["content"][0]["text"].as_str().unwrap().to_owned())
            .collect()
    };
    let docs_a = crate::documents::docs::folder(a.storage.directory(), PROJECT).unwrap();
    let docs_b = crate::documents::docs::folder(b.storage.directory(), PROJECT).unwrap();
    a.sync(&server).await;
    write(
        docs_a.join("page-1.json"),
        &page(&[("x", "一"), ("y", "二")]),
    );
    assert!(a.sync(&server).await.errors.is_empty());
    let received = b.sync(&server).await;
    assert!(received.errors.is_empty(), "{:?}", received.errors);
    assert_eq!(texts(&docs_b), ["一", "二"]);

    // Each side edits a different paragraph before syncing again.
    write(
        docs_a.join("page-1.json"),
        &page(&[("x", "一·A"), ("y", "二")]),
    );
    write(
        docs_b.join("page-1.json"),
        &page(&[("x", "一"), ("y", "二·B")]),
    );
    assert!(a.sync(&server).await.errors.is_empty());
    let merged = b.sync(&server).await;
    assert!(merged.errors.is_empty(), "{:?}", merged.errors);
    assert_eq!(texts(&docs_b), ["一·A", "二·B"]);
    assert!(a.sync(&server).await.errors.is_empty());
    assert_eq!(texts(&docs_a), ["一·A", "二·B"]);
    // No conflict copies of pages.
    assert_eq!(fs::read_dir(&docs_b).unwrap().count(), 1);
}

#[tokio::test]
async fn a_second_device_receives_the_whole_project() {
    let server = memory::Server::default();
    let first = Machine::new("device-a", "owner");
    let second = Machine::new("device-b", "owner");
    // Device A: literature with a paired note and image, code with an
    // environment that must stay local, and a project note.
    first.sync(&server).await;
    let library = first.library_root();
    write(library.join("papers/paper.pdf"), "%PDF-1.7 bytes");
    write(
        library.join("papers/paper.notes.md"),
        "# Notes\n![fig](../.scientify/note-assets/fig.png)",
    );
    write(library.join(".scientify/note-assets/fig.png"), "png bytes");
    let code = first.code_root();
    write(code.join("train.py"), "print('train')");
    write(code.join(".venv/lib/site.py"), "local only");
    write(code.join("__pycache__/train.cpython-312.pyc"), "cache");
    first.edit(|data| {
        data["records"] = json!([note("note-1", "Plan", "Read the paper")]);
        data["projects"][0]["question"] = json!("Does it scale?");
    });
    let pushed = first.sync(&server).await;
    assert!(pushed.errors.is_empty(), "{:?}", pushed.errors);
    assert!(server
        .entity(PROJECT, "code", ".venv/lib/site.py")
        .is_none());

    let received = second.sync(&server).await;
    assert!(received.errors.is_empty(), "{:?}", received.errors);
    let library = second.library_root();
    // The library hands back canonical paths (`\\?\C:\...` on Windows).
    assert!(library
        .canonicalize()
        .unwrap()
        .starts_with(second.documents.canonicalize().unwrap()));
    assert_eq!(
        fs::read_to_string(library.join("papers/paper.pdf")).unwrap(),
        "%PDF-1.7 bytes"
    );
    assert!(library.join("papers/paper.notes.md").is_file());
    assert!(library.join(".scientify/note-assets/fig.png").is_file());
    assert_eq!(
        fs::read_to_string(second.code_root().join("train.py")).unwrap(),
        "print('train')"
    );
    assert!(!second.code_root().join(".venv").exists());
    assert_eq!(second.records()[0]["body"], "Read the paper");
    let data = second.storage.load().unwrap().unwrap();
    assert_eq!(data["projects"][0]["question"], "Does it scale?");

    // Nothing left to do on either side.
    let again = second.sync(&server).await;
    assert_eq!((again.applied, again.pushed), (0, 0));
    let again = first.sync(&server).await;
    assert_eq!((again.applied, again.pushed), (0, 0));
}

#[tokio::test]
async fn edits_and_deletions_travel_both_ways() {
    let server = memory::Server::default();
    let first = Machine::new("device-a", "owner");
    let second = Machine::new("device-b", "owner");
    first.sync(&server).await;
    write(first.code_root().join("train.py"), "v1");
    write(first.library_root().join("old.pdf"), "old");
    first.edit(|data| data["records"] = json!([note("note-1", "Plan", "v1")]));
    first.sync(&server).await;
    second.sync(&server).await;

    write(second.code_root().join("train.py"), "v2 from b");
    fs::remove_file(second.library_root().join("old.pdf")).unwrap();
    second.edit(|data| data["records"][0]["body"] = json!("v2 from b"));
    let outcome = second.sync(&server).await;
    assert_eq!(outcome.pushed, 3, "{outcome:?}");

    let outcome = first.sync(&server).await;
    assert!(outcome.errors.is_empty(), "{:?}", outcome.errors);
    assert_eq!(
        fs::read_to_string(first.code_root().join("train.py")).unwrap(),
        "v2 from b"
    );
    assert!(!first.library_root().join("old.pdf").exists());
    assert_eq!(first.records()[0]["body"], "v2 from b");
}

#[tokio::test]
async fn concurrent_edits_keep_both_versions() {
    let server = memory::Server::default();
    let first = Machine::new("device-a", "owner");
    let second = Machine::new("device-b", "owner");
    first.sync(&server).await;
    write(first.code_root().join("train.py"), "base");
    first.edit(|data| data["records"] = json!([note("note-1", "Plan", "base")]));
    first.sync(&server).await;
    second.sync(&server).await;

    write(first.code_root().join("train.py"), "from a");
    first.edit(|data| data["records"][0]["body"] = json!("from a"));
    write(second.code_root().join("train.py"), "from b");
    second.edit(|data| data["records"][0]["body"] = json!("from b"));
    first.sync(&server).await;
    let outcome = second.sync(&server).await;
    assert_eq!(outcome.conflicts, 2, "{outcome:?}");

    // B keeps A's version under the original names and its own as copies.
    let code = second.code_root();
    assert_eq!(fs::read_to_string(code.join("train.py")).unwrap(), "from a");
    let copies: Vec<_> = fs::read_dir(&code)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains("冲突副本"))
        .collect();
    assert_eq!(copies.len(), 1);
    assert_eq!(fs::read_to_string(code.join(&copies[0])).unwrap(), "from b");
    let records = second.records();
    assert!(records
        .iter()
        .any(|r| r["id"] == "note-1" && r["body"] == "from a"));
    assert!(records
        .iter()
        .any(|r| r["title"] == "Plan（冲突副本）" && r["body"] == "from b"));

    // A then receives B's copies, so both devices hold both versions.
    first.sync(&server).await;
    assert!(first.code_root().join(&copies[0]).is_file());
    assert_eq!(first.records().len(), 2);
}

#[tokio::test]
async fn viewers_receive_but_never_push() {
    let server = memory::Server::default();
    let owner = Machine::new("device-a", "owner");
    let viewer = Machine::new("device-v", "viewer");
    owner.sync(&server).await;
    write(owner.code_root().join("train.py"), "owner");
    owner.sync(&server).await;
    viewer.sync(&server).await;
    assert!(viewer.code_root().join("train.py").is_file());
    write(viewer.code_root().join("mine.py"), "viewer edit");
    let outcome = viewer.sync(&server).await;
    assert_eq!(outcome.pushed, 0);
    assert!(server.entity(PROJECT, "code", "mine.py").is_none());
}

#[tokio::test]
async fn the_default_experiment_converges_without_copies() {
    let server = memory::Server::default();
    let first = Machine::new("device-a", "owner");
    let second = Machine::new("device-b", "owner");
    first.edit(|data| data["experiments"][0]["purpose"] = json!("baseline"));
    first.sync(&server).await;
    let outcome = second.sync(&server).await;
    let data = second.storage.load().unwrap().unwrap();
    let experiments = data["experiments"].as_array().unwrap();
    assert_eq!(experiments.len(), 1, "{outcome:?}");
    assert_eq!(experiments[0]["purpose"], "baseline");
    assert_eq!(experiments[0]["root"], "");
}

/// One device talking to a real collaboration server over HTTP.
struct Live {
    _temp: tempfile::TempDir,
    state: crate::AppState,
    library: LocalLibrary,
    documents: PathBuf,
    id: String,
    project: String,
}

impl Live {
    fn new(id: &str, project: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let storage = Storage::open(temp.path().join("CapsioData/workspace")).unwrap();
        let files = ResearchFiles::new(storage.directory().to_path_buf());
        let library = LocalLibrary::new(storage.directory().to_path_buf());
        let mut data = workspace::empty();
        let now = workspace::now();
        data["projects"] = json!([{
            "id": project, "name": "Live study", "question": "", "createdAt": now,
            "updatedAt": now, "collaborationRole": "owner",
        }]);
        data["revision"] = json!(1);
        storage.save(data, 0).unwrap();
        let documents = temp.path().join("Documents");
        Self {
            state: crate::AppState {
                storage: std::sync::Arc::new(storage),
                files: std::sync::Arc::new(files),
                legacy: temp.path().join("legacy"),
            },
            _temp: temp,
            library,
            documents,
            id: id.into(),
            project: project.into(),
        }
    }

    fn sign_in(&self, tokens: &Value) {
        super::super::write_auth(
            &self.state,
            &super::super::AuthTokens {
                access_token: tokens["accessToken"].as_str().unwrap().into(),
                refresh_token: tokens["refreshToken"].as_str().unwrap().into(),
                user_id: tokens["user"]["id"].as_str().unwrap().into(),
                phone: tokens["user"]["phone"].as_str().unwrap().into(),
            },
        )
        .unwrap();
    }

    async fn sync(&self, endpoint: &str) -> Outcome {
        let device = Device {
            storage: &self.state.storage,
            files: &self.state.files,
            library: &self.library,
            device_id: self.id.clone(),
            documents: self.documents.clone(),
        };
        let remote = Remote::Http {
            state: &self.state,
            endpoint: endpoint.into(),
        };
        let outcome = sync(&device, &remote, &self.project).await.unwrap();
        assert!(outcome.errors.is_empty(), "{:?}", outcome.errors);
        outcome
    }

    fn library_root(&self) -> PathBuf {
        self.library
            .root(&self.project)
            .unwrap()
            .expect("library folder")
    }

    fn code_root(&self) -> PathBuf {
        crate::research::project_root(&self.state.storage, &self.state.files, &self.project)
            .unwrap()
    }

    fn edit(&self, change: impl FnOnce(&mut Value)) {
        let mut data = self.state.storage.load().unwrap().unwrap();
        let revision = data["revision"].as_u64().unwrap();
        change(&mut data);
        data["revision"] = json!(revision + 1);
        self.state.storage.save(data, revision).unwrap();
    }

    fn records(&self) -> Vec<Value> {
        self.state.storage.load().unwrap().unwrap()["records"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }
}

/// Same account on two devices against a running server, with files going
/// through OSS. Use a number from the server's DEV_SMS_PHONES: it signs in
/// with DEV_SMS_CODE (default 123456) and receives no SMS. Run
/// `CAPSIO_E2E_ENDPOINT=http://127.0.0.1:8090 CAPSIO_E2E_PHONE=<number>
/// cargo test -p capsio --lib live_server -- --ignored`.
#[tokio::test]
#[ignore]
async fn live_server_keeps_one_account_in_sync_on_two_devices() {
    let Ok(endpoint) = std::env::var("CAPSIO_E2E_ENDPOINT") else {
        return;
    };
    let phone = std::env::var("CAPSIO_E2E_PHONE")
        .expect("CAPSIO_E2E_PHONE: a number listed in the server's DEV_SMS_PHONES");
    let phone = phone.as_str();
    let code = std::env::var("CAPSIO_E2E_CODE").unwrap_or_else(|_| "123456".into());
    let project = format!("live-{}", uuid::Uuid::new_v4());
    let first = Live::new("device-a", &project);
    let second = Live::new("device-b", &project);
    // Device A signs in by code; device B gets its own tokens for the same account.
    super::super::request_json(
        &endpoint,
        "/auth/send-code",
        reqwest::Method::POST,
        None,
        Some(json!({"phone": phone})),
    )
    .await
    .unwrap();
    let login = super::super::request_json(
        &endpoint,
        "/auth/login",
        reqwest::Method::POST,
        None,
        Some(json!({"phone": phone, "code": code})),
    )
    .await
    .unwrap();
    first.sign_in(&login);
    let other = super::super::request_json(
        &endpoint,
        "/auth/refresh",
        reqwest::Method::POST,
        None,
        Some(json!({"refreshToken": login["refreshToken"]})),
    )
    .await
    .unwrap();
    second.sign_in(&other);
    super::super::auth_request(
        &first.state,
        &endpoint,
        "/projects",
        reqwest::Method::POST,
        Some(json!({"name": "Live study", "id": project})),
    )
    .await
    .unwrap();

    // The first sync gives device A its literature folder.
    first.sync(&endpoint).await;
    let library = first.library_root();
    write(library.join("papers/paper.pdf"), "%PDF-1.7 live");
    write(library.join("papers/paper.notes.md"), "# Notes");
    write(first.code_root().join("train.py"), "print('a')");
    first.edit(|data| {
        data["records"] = json!([note("note-1", "Plan", "from a")]);
        data["records"][0]["project"] = json!(project);
        data["projects"][0]["question"] = json!("Does it travel?");
    });
    first.sync(&endpoint).await;
    second.sync(&endpoint).await;
    assert_eq!(second.records()[0]["body"], "from a");
    let data = second.state.storage.load().unwrap().unwrap();
    assert_eq!(data["projects"][0]["question"], "Does it travel?");
    let library = second.library_root();
    assert_eq!(
        fs::read_to_string(library.join("papers/paper.pdf")).unwrap(),
        "%PDF-1.7 live"
    );
    assert!(library.join("papers/paper.notes.md").is_file());
    assert_eq!(
        fs::read_to_string(second.code_root().join("train.py")).unwrap(),
        "print('a')"
    );

    second.edit(|data| data["records"][0]["body"] = json!("from b"));
    write(second.code_root().join("train.py"), "print('b')");
    fs::remove_file(library.join("papers/paper.pdf")).unwrap();
    second.sync(&endpoint).await;
    first.sync(&endpoint).await;
    assert_eq!(first.records()[0]["body"], "from b");
    assert_eq!(
        fs::read_to_string(first.code_root().join("train.py")).unwrap(),
        "print('b')"
    );
    assert!(!first.library_root().join("papers/paper.pdf").exists());

    first.edit(|data| data["records"][0]["body"] = json!("a2"));
    second.edit(|data| data["records"][0]["body"] = json!("b2"));
    first.sync(&endpoint).await;
    let outcome = second.sync(&endpoint).await;
    assert_eq!(outcome.conflicts, 1, "{outcome:?}");
    let records = second.records();
    assert!(records
        .iter()
        .any(|r| r["id"] == "note-1" && r["body"] == "a2"));
    assert!(records
        .iter()
        .any(|r| r["body"] == "b2" && r["id"] != "note-1"));
    first.sync(&endpoint).await;
    assert_eq!(first.records().len(), 2);

    first.edit(|data| {
        data["records"]
            .as_array_mut()
            .unwrap()
            .retain(|r| r["id"] == "note-1")
    });
    first.sync(&endpoint).await;
    second.sync(&endpoint).await;
    assert_eq!(second.records().len(), 1);
    // A sync with nothing new changes nothing on either side.
    let quiet = second.sync(&endpoint).await;
    assert_eq!((quiet.applied, quiet.pushed), (0, 0));
}
