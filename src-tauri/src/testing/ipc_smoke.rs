//! Exercises actual commands and generated ACL without opening a native window.
//! The mock runtime does not replace a packaged WebView2 end-to-end check.
use crate::*;
// Tauri normally applies the Common-Controls v6 manifest only to its app binary.
// Referencing the test runtime also links native menu/dialog imports, so the test
// executable needs that same generated manifest even though it opens no window.
#[cfg(all(windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
unsafe extern "C" {}
use serde_json::json;
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindow,
};

#[test]
fn translation_service_passes_generated_acl_only_for_local_app_views() {
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![
            translation::yita::translation_service
        ])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for label in ["main", "untrusted"] {
        let window = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
            .build()
            .unwrap();
        for source in [origin, "https://untrusted.example"] {
            // An unsupported action reaches the real handler without starting a native process.
            let error = invoke(
                &window,
                "translation_service",
                json!({"action":{"type":"invalid"}}),
                source,
            )
            .unwrap_err();
            if label != "untrusted" && source == origin {
                assert_eq!(error, json!("未知翻译操作。"));
            } else {
                assert!(
                    error.to_string().contains("not allowed"),
                    "{label}: {error}"
                );
            }
        }
    }
}

#[test]
fn assistant_context_obeys_generated_acl_and_reads_only_the_bound_library_and_note() {
    let temp = tempfile::tempdir().unwrap();
    let storage = Arc::new(Storage::open(temp.path().join("data")).unwrap());
    let root = temp.path().join("papers");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("paper.pdf"), b"%PDF-1.4 fixture").unwrap();
    let mut data = capsio_core::workspace::empty();
    data["projects"] = json!([{"id":"papers-project","name":"fixture","space":"personal","question":"","createdAt":""}]);
    data["revision"] = json!(1);
    storage.save(data, 0).unwrap();
    let library = literature::library::LibraryState::new(storage.directory().to_path_buf());
    library.service.mount("papers-project", &root).unwrap();
    let binding = library.service.open("papers-project", "paper.pdf").unwrap();
    library
        .service
        .save_note(
            "papers-project",
            &binding.id,
            "linked-note-fixture",
            None,
            None,
        )
        .unwrap();
    let app = mock_builder()
        .manage(AppState {
            files: Arc::new(capsio_core::research::ResearchFiles::new(
                storage.directory().to_path_buf(),
            )),
            storage,
            legacy: temp.path().join("legacy"),
        })
        .manage(library)
        .invoke_handler(tauri::generate_handler![agent::materials::agent_context])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    {
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let body = json!({"request":{"projectId":"papers-project","domain":"literature","conversationId":"chat1","resourceId":binding.id}});
        let value: Value = invoke(&window, "agent_context", body.clone(), origin)
            .unwrap()
            .deserialize()
            .unwrap();
        assert!(value["materials"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["text"] == "linked-note-fixture"));
        // New literature chats work in the project's AI workspace, never among the papers.
        let bound = value["root"].as_str().unwrap();
        assert!(bound.ends_with("ai-papers-project"), "{bound}");
        assert_ne!(bound, root.canonicalize().unwrap().display().to_string());
        assert!(invoke(&window, "agent_context", body, "https://untrusted.example").is_err());
        assert!(invoke(&window, "agent_context", json!({"request":{"projectId":"other-project","domain":"literature","conversationId":"chat1"}}), origin).is_err());
        assert!(invoke(&window, "agent_context", json!({"request":{"projectId":"papers-project","domain":"literature","conversationId":"chat1","workspaceRoot":temp.path()}}), origin).is_err());
        // A later capture must read disk again, including changes made outside the editor.
        std::fs::write(root.join(&binding.note_path), "externally-updated-note").unwrap();
        let fresh: Value = invoke(&window, "agent_context", json!({"request":{"projectId":"papers-project","domain":"literature","conversationId":"chat1","resourceId":binding.id}}), origin).unwrap().deserialize().unwrap();
        assert!(fresh.to_string().contains("externally-updated-note"));
        std::fs::write(root.join(&binding.note_path), "linked-note-fixture").unwrap();
    }
}

#[test]
fn runtime_window_icon_uses_high_resolution_frame() {
    let context: tauri::Context<MockRuntime> = crate::app_context();
    let icon = context.default_window_icon().expect("application icon");
    // Windows takes the first ICO frame (256 px) and macOS a 512 px PNG; a
    // 16 px frame here would be upscaled into a blurry window icon.
    assert_eq!(icon.width(), icon.height());
    assert!(icon.width() >= 256, "window icon is {} px", icon.width());
}

#[test]
fn chat_stream_commands_are_registered_and_remote_pages_cannot_call_them() {
    let app = mock_builder()
        .manage(ai::stream::ChatState::default())
        .invoke_handler(tauri::generate_handler![
            ai::stream::research_chat_stream,
            ai::stream::research_chat_cancel,
            ai::verification::research_verify_model
        ])
        .build(crate::app_context())
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    let cancel = json!({"requestId":uuid::Uuid::new_v4().to_string()});
    invoke(&window, "research_chat_cancel", cancel.clone(), origin).unwrap();
    assert!(invoke(
        &window,
        "research_chat_cancel",
        cancel,
        "https://example.com"
    )
    .is_err());
    for (command, args) in [
        (
            "research_chat_stream",
            json!({"requestId":"invalid-id","channel":"__CHANNEL__:123","request":{"endpoint":"http://localhost","provider":"openai","model":"fixture","messages":[{"role":"user","content":"test"}]}}),
        ),
        (
            "research_verify_model",
            json!({"request":{"endpoint":"invalid","provider":"openai","model":"fixture"}}),
        ),
    ] {
        let error = invoke(&window, command, args.clone(), origin)
            .unwrap_err()
            .to_string();
        assert!(
            !error.contains("not allowed") && !error.contains("Command not found"),
            "{error}"
        );
        assert!(invoke(&window, command, args, "https://example.com").is_err());
    }
}

#[test]
fn literature_mutations_share_directory_leases_with_agent_tasks() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("papers");
    std::fs::create_dir(&root).unwrap();
    let storage = Arc::new(Storage::open(temp.path().join("data")).unwrap());
    let mut data = capsio_core::workspace::empty();
    data["projects"] = json!([{"id":"papers-project","name":"Papers","space":"personal","createdAt":"now","question":""}]);
    data["revision"] = json!(1);
    storage.save(data, 0).unwrap();
    let library = literature::library::LibraryState::new(storage.directory().to_path_buf());
    library.service.mount("papers-project", &root).unwrap();
    std::fs::write(root.join("a.pdf"), b"%PDF-1.4 test").unwrap();
    let binding = library.service.open("papers-project", "a.pdf").unwrap();
    let app = mock_builder()
        .manage(AppState {
            files: Arc::new(capsio_core::research::ResearchFiles::new(
                storage.directory().to_path_buf(),
            )),
            storage,
            legacy: temp.path().join("legacy"),
        })
        .manage(library)
        .invoke_handler(tauri::generate_handler![
            literature::library::library_command,
            literature::library::library_note
        ])
        .build(crate::app_context())
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    let task = code::Lease::agent(&root).unwrap();
    invoke(
        &window,
        "library_command",
        json!({"projectId":"papers-project","operation":{"op":"scan"}}),
        origin,
    )
    .unwrap();
    for operation in [
        json!({"op":"mkdir","path":"blocked"}),
        json!({"op":"detach"}),
    ] {
        let error = invoke(
            &window,
            "library_command",
            json!({"projectId":"papers-project","operation":operation}),
            origin,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("活动任务"), "{error}");
    }
    assert!(!root.join("blocked").exists());
    assert!(app
        .state::<literature::library::LibraryState>()
        .service
        .root("papers-project")
        .unwrap()
        .is_some());
    drop(task);
    invoke(
        &window,
        "library_command",
        json!({"projectId":"papers-project","operation":{"op":"mkdir","path":"allowed"}}),
        origin,
    )
    .unwrap();
    assert!(root.join("allowed").is_dir());
    let mutation = code::Lease::mutation(&root).unwrap();
    let note_request = json!({"projectId":"papers-project","id":binding.id,"content":"saved note"});
    let error = invoke(&window, "library_note", note_request.clone(), origin)
        .unwrap_err()
        .to_string();
    assert!(error.contains("活动任务"), "{error}");
    assert!(!root.join("a.notes.md").exists());
    invoke(
        &window,
        "library_note",
        json!({"projectId":"papers-project","id":binding.id}),
        origin,
    )
    .unwrap();
    drop(mutation);
    let task = code::Lease::agent(&root).unwrap();
    invoke(&window, "library_note", note_request, origin).unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("a.notes.md")).unwrap(),
        "saved note"
    );
    drop(task);
}

#[test]
fn experiment_registration_uses_native_acl_and_enables_only_its_own_projects_root() {
    let temp = tempfile::tempdir().unwrap();
    let storage = Arc::new(Storage::open(temp.path().join("data/workspace")).unwrap());
    let files = Arc::new(capsio_core::research::ResearchFiles::new(
        storage.directory().to_path_buf(),
    ));
    let mut data = capsio_core::workspace::empty();
    data["projects"] = json!([{"id":"p1","name":"Research","space":"personal","question":"","createdAt":"now"},{"id":"p2","name":"Other","space":"personal","question":"","createdAt":"now"}]);
    data["revision"] = json!(1);
    storage.save(data, 0).unwrap();
    let app = mock_builder()
        .manage(AppState {
            storage: storage.clone(),
            files,
            legacy: temp.path().join("legacy"),
        })
        .manage(agent::AgentState::default())
        .manage(experiments::ExperimentState::new(temp.path().join("runs")))
        .invoke_handler(tauri::generate_handler![
            experiments::catalog::experiment_prepare,
            workspace_save,
            research::research_read_file,
            research::research_write_file
        ])
        .build(crate::app_context())
        .unwrap();
    let workspace = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    // Research tools run in the application window; any other webview is refused.
    let outsider = tauri::WebviewWindowBuilder::new(&app, "untrusted", Default::default())
        .build()
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for (window, url) in [(&outsider, origin), (&workspace, "https://example.com")] {
        assert!(invoke(
            window,
            "experiment_prepare",
            json!({"projectId":"p1","source":"empty"}),
            url
        )
        .is_err());
    }
    let prepared: Value = invoke(
        &workspace,
        "experiment_prepare",
        json!({"projectId":"p1","source":"empty"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    let root = prepared["root"].as_str().unwrap();
    assert!(PathBuf::from(root)
        .starts_with(storage.directory().canonicalize().unwrap().join("projects")));
    let args = json!({"projectId":"p1","workspaceRoot":root,"path":"train.py","content":"print('isolated')","expectedVersion":null});
    assert!(invoke(&workspace, "research_write_file", args.clone(), origin).is_err());
    let mut data = storage.load().unwrap().unwrap();
    data["experiments"].as_array_mut().unwrap().push(json!({"id":prepared["id"],"project":"p1","name":"Ablation","purpose":"test","source":"empty","root":root,"createdAt":"now","updatedAt":"now"}));
    data["revision"] = json!(2);
    invoke(
        &workspace,
        "workspace_save",
        json!({"workspace":data,"expectedRevision":1}),
        origin,
    )
    .unwrap();
    invoke(&workspace, "research_write_file", args, origin).unwrap();
    let read: Value = invoke(
        &workspace,
        "research_read_file",
        json!({"projectId":"p1","workspaceRoot":root,"path":"train.py"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(read["content"], "print('isolated')");
    assert!(invoke(
        &workspace,
        "research_read_file",
        json!({"projectId":"p2","workspaceRoot":root,"path":"train.py"}),
        origin
    )
    .is_err());
}

#[test]
fn git_commands_enforce_acl_and_use_the_selected_registered_worktree() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("source");
    std::fs::create_dir(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let storage = Arc::new(Storage::open(temp.path().join("data")).unwrap());
    let mut data = capsio_core::workspace::empty();
    data["projects"] = json!([{"id":"git-project","name":"Git","space":"personal","createdAt":"2026-10-02","question":"fixture","path":root}]);
    data["revision"] = json!(1);
    storage.save(data, 0).unwrap();
    let files = Arc::new(capsio_core::research::ResearchFiles::new(
        storage.directory().to_path_buf(),
    ));
    let app = mock_builder()
        .manage(AppState {
            storage,
            files,
            legacy: temp.path().join("legacy"),
        })
        .invoke_handler(tauri::generate_handler![
            git::code_git_inspect,
            git::code_git_action,
            git::code_git_diff,
            research::research_read_file,
            research::research_write_file
        ])
        .build(crate::app_context())
        .unwrap();
    let workspace = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    // Research tools run in the application window; any other webview is refused.
    let outsider = tauri::WebviewWindowBuilder::new(&app, "untrusted", Default::default())
        .build()
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for command in ["code_git_inspect", "code_git_action", "code_git_diff"] {
        for (window, url) in [(&outsider, origin), (&workspace, "https://example.com")] {
            assert!(invoke(window, command, json!({}), url)
                .unwrap_err()
                .to_string()
                .contains("not allowed"));
        }
    }
    let initial: Value = invoke(
        &workspace,
        "code_git_inspect",
        json!({"projectId":"git-project"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(initial["repository"], false);
    invoke(
        &workspace,
        "code_git_action",
        json!({"projectId":"git-project","request":{"kind":"init"}}),
        origin,
    )
    .unwrap();
    for (key, value) in [
        ("user.name", "Fixture"),
        ("user.email", "fixture@example.test"),
    ] {
        let mut command = research::git_command(&root).unwrap();
        command.args(["config", key, value]);
        assert!(research::bounded_git_full(command).unwrap().0.success());
    }
    invoke(&workspace, "research_write_file", json!({"projectId":"git-project","path":"train.py","content":"baseline\n","expectedVersion":null}), origin).unwrap();
    invoke(
        &workspace,
        "code_git_action",
        json!({"projectId":"git-project","request":{"kind":"stage","path":"train.py"}}),
        origin,
    )
    .unwrap();
    invoke(
        &workspace,
        "code_git_action",
        json!({"projectId":"git-project","request":{"kind":"commit","message":"baseline"}}),
        origin,
    )
    .unwrap();
    let target = temp.path().join("worktree");
    invoke(&workspace, "code_git_action", json!({"projectId":"git-project","request":{"kind":"worktree-add","name":"feature/test","target":target}}), origin).unwrap();
    let tree = target.canonicalize().unwrap();
    let opened: Value = invoke(
        &workspace,
        "code_git_inspect",
        json!({"projectId":"git-project","workspaceRoot":tree}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(opened["branch"], "feature/test");
    let file: Value = invoke(
        &workspace,
        "research_read_file",
        json!({"projectId":"git-project","workspaceRoot":tree,"path":"train.py"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    invoke(&workspace, "research_write_file", json!({"projectId":"git-project","workspaceRoot":tree,"path":"train.py","content":"worktree only\n","expectedVersion":file["version"]}), origin).unwrap();
    let base: Value = invoke(
        &workspace,
        "research_read_file",
        json!({"projectId":"git-project","path":"train.py"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(base["content"], "baseline\n");
    assert!(invoke(
        &workspace,
        "research_read_file",
        json!({"projectId":"git-project","workspaceRoot":temp.path(),"path":"train.py"}),
        origin
    )
    .is_err());
    let _task = code::Lease::agent(&tree).unwrap();
    assert!(invoke(&workspace, "code_git_action", json!({"projectId":"git-project","workspaceRoot":tree,"request":{"kind":"branch-switch","name":"main"}}), origin).is_err());
}

#[test]
fn experiment_commands_use_workspace_only_acl_and_real_processes() {
    let temporary = tempfile::tempdir().unwrap();
    let directory = temporary.path().join("workspace");
    let storage = Arc::new(Storage::open(directory.clone()).unwrap());
    let mut data = capsio_core::workspace::empty();
    data["projects"] = json!([{"id":"execution-project","name":"Execution","question":"Test","createdAt":"2026-10-01","space":"personal"}]);
    data["revision"] = json!(1);
    storage.save(data, 0).unwrap();
    let files = Arc::new(capsio_core::research::ResearchFiles::new(directory.clone()));
    let root = files.project_root("execution-project", None).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let app = mock_builder()
        .manage(AppState {
            storage,
            files,
            legacy: temporary.path().join("legacy"),
        })
        .manage(experiments::ExperimentState::new(
            directory.join("experiments"),
        ))
        .invoke_handler(tauri::generate_handler![
            experiments::experiment_start,
            experiments::experiment_list,
            experiments::experiment_stop,
            experiments::experiment_log,
            experiments::experiment_artifacts,
            experiments::experiment_read_artifact,
            research::research_git_diff
        ])
        .build(crate::app_context())
        .unwrap();
    let trusted = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let denied = tauri::WebviewWindowBuilder::new(&app, "untrusted", Default::default())
        .build()
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for cmd in [
        "experiment_start",
        "experiment_list",
        "experiment_stop",
        "experiment_log",
        "experiment_artifacts",
        "experiment_read_artifact",
        "research_git_diff",
    ] {
        for (window, source) in [(&denied, origin), (&trusted, "https://example.com")] {
            let e = invoke(window, cmd, json!({}), source).expect_err("untrusted IPC must fail");
            assert!(e.to_string().contains("not allowed"), "{cmd}: {e}");
        }
    }
    let (exe, args) = if cfg!(windows) {
        (
            std::env::var("SystemRoot").unwrap() + "/System32/whoami.exe",
            vec![],
        )
    } else {
        ("/bin/echo".into(), vec!["native-experiment-test"])
    };
    let run: Value = invoke(&trusted,"experiment_start",json!({"projectId":"execution-project","configuration":{"id":"test","name":"Native test","executable":exe,"args":args,"cwd":"."}}),origin).unwrap().deserialize().unwrap();
    let id = run["id"].as_str().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let runs: Value = invoke(&trusted, "experiment_list", json!({}), origin)
            .unwrap()
            .deserialize()
            .unwrap();
        if runs[0]["status"] != "running" {
            assert_eq!(runs[0]["status"], "completed", "{:?}", runs[0]);
            assert_eq!(runs[0]["exitCode"], 0);
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let log: String = invoke(&trusted, "experiment_log", json!({"runId":id}), origin)
        .unwrap()
        .deserialize()
        .unwrap();
    assert!(!log.trim().is_empty());
    assert!(directory
        .join("experiments")
        .join(id)
        .join("record.json")
        .is_file());
    let list: Value = invoke(
        &trusted,
        "experiment_artifacts",
        json!({"runId":id}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(list, json!([]));
    let artifacts = directory.join("experiments").join(id).join("artifacts");
    std::fs::write(artifacts.join("metrics.json"), "{\"accuracy\":0.8}").unwrap();
    let artifact: Value = invoke(
        &trusted,
        "experiment_read_artifact",
        json!({"runId":id,"path":"metrics.json"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(artifact["content"], "{\"accuracy\":0.8}");
    assert!(invoke(
        &trusted,
        "experiment_read_artifact",
        json!({"runId":id,"path":"../record.json"}),
        origin
    )
    .is_err());
    assert!(invoke(&trusted, "experiment_stop", json!({"runId":id}), origin).is_ok());
    assert!(invoke(
        &trusted,
        "research_git_diff",
        json!({"projectId":"execution-project","path":"../outside"}),
        origin
    )
    .is_err());
}

pub(crate) fn invoke(
    window: &WebviewWindow<MockRuntime>,
    command: &str,
    body: Value,
    origin: &str,
) -> Result<InvokeResponseBody, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: origin.parse().unwrap(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
}

#[test]
fn model_discovery_and_verification_pass_generated_acl_only_for_local_app_views() {
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![
            ai::research_list_models,
            ai::research_test_model,
            ai::research_ask_ai,
        ])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    let untrusted = tauri::WebviewWindowBuilder::new(&app, "browser-untrusted", Default::default())
        .build()
        .unwrap();
    {
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (endpoint, server) = ai::tests::server(vec![
            ("200 OK", r#"{"data":[{"id":"ipc-chat"}]}"#),
            ("200 OK", r#"{"choices":[{"message":{"content":"OK"}}]}"#),
            (
                "200 OK",
                r#"{"choices":[{"message":{"content":"chat answer"}}]}"#,
            ),
        ]);
        let request = json!({"endpoint":endpoint,"apiKey":"ipc-test-only-key","provider":"openai","model":"ipc-chat","messages":[{"role":"user","content":"Chat via IPC"}]});
        for command in [
            "research_list_models",
            "research_test_model",
            "research_ask_ai",
        ] {
            for (view, source) in [(&untrusted, origin), (&window, "https://example.com")] {
                let error = match invoke(view, command, json!({"request":request}), source) {
                    Err(error) => error.to_string(),
                    Ok(_) => panic!("external content must not have model API access"),
                };
                assert!(error.contains("not allowed"), "{command}: {error}");
            }
        }
        let models: Value = invoke(
            &window,
            "research_list_models",
            json!({"request":request}),
            origin,
        )
        .expect("model discovery must pass the generated application ACL")
        .deserialize()
        .unwrap();
        assert_eq!(models[0]["id"], "ipc-chat");
        let verified: Value = invoke(
            &window,
            "research_test_model",
            json!({"request":request}),
            origin,
        )
        .expect("chat verification must pass the generated application ACL")
        .deserialize()
        .unwrap();
        assert!(verified.is_null());
        let answer: String = invoke(
            &window,
            "research_ask_ai",
            json!({"request":request}),
            origin,
        )
        .expect("chat must remain available after configuration")
        .deserialize()
        .unwrap();
        assert_eq!(answer, "chat answer");
        let sent = server.join().unwrap();
        assert_eq!(sent.len(), 3);
        assert!(sent[0].starts_with("GET /v1/models "));
        assert!(sent[1].contains("Reply OK."));
        assert!(!sent[1].contains("Chat via IPC"));
        assert!(sent[2].contains("Chat via IPC"));
    }
}

#[test]
fn ipc_acl_and_local_file_pdf_workflow_are_wired() {
    let temporary = tempfile::tempdir().unwrap();
    let directory = temporary.path().join("workspace");
    let storage = Arc::new(Storage::open(directory.clone()).unwrap());
    let files = Arc::new(capsio_core::research::ResearchFiles::new(directory.clone()));
    let app = mock_builder()
        .manage(agent::AgentState::default())
        .manage(experiments::ExperimentState::new(
            directory.join("experiments"),
        ))
        .manage(AppState {
            storage: storage.clone(),
            files: files.clone(),
            legacy: temporary.path().join("unused-legacy"),
        })
        .invoke_handler(tauri::generate_handler![
            workspace_load,
            workspace_save,
            research::research_list_files,
            research::research_read_file,
            research::research_write_file,
            research::research_read_pdf,
        ])
        .build(crate::app_context())
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let denied_window = tauri::WebviewWindowBuilder::new(&app, "untrusted", Default::default())
        .build()
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    let initial: Value = invoke(&window, "workspace_load", json!({}), origin)
        .unwrap()
        .deserialize()
        .unwrap();
    assert!(initial["workspace"].is_null());
    let mut workspace = capsio_core::workspace::empty();
    workspace["projects"] = json!([{"id":"smoke-project","name":"IPC smoke","question":"Local persistence?","createdAt":"2026-09-23"}]);
    workspace["revision"] = json!(1);
    let saved: Value = invoke(
        &window,
        "workspace_save",
        json!({"workspace":workspace,"expectedRevision":0}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert_eq!(saved["revision"], 1);
    let new_file = json!({"projectId":"smoke-project","path":"研究/main.md","content":"# Native IPC\nSaved through Tauri.","expectedVersion":null});
    let created: Value = invoke(&window, "research_write_file", new_file, origin)
        .unwrap()
        .deserialize()
        .unwrap();
    let read_args = json!({"projectId":"smoke-project","path":"研究/main.md"});
    let opened: Value = invoke(&window, "research_read_file", read_args.clone(), origin)
        .unwrap()
        .deserialize()
        .unwrap();
    assert_eq!(opened["content"], "# Native IPC\nSaved through Tauri.");
    assert_eq!(opened["version"], created["version"]);
    let list: Value = invoke(
        &window,
        "research_list_files",
        json!({"projectId":"smoke-project"}),
        origin,
    )
    .unwrap()
    .deserialize()
    .unwrap();
    assert!(list
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == "研究/main.md"));
    assert!(invoke(&window, "research_write_file", json!({"projectId":"smoke-project","path":"研究/main.md","content":"stale","expectedVersion":"stale"}), origin).is_err());
    assert!(invoke(
        &window,
        "research_read_file",
        json!({"projectId":"smoke-project","path":"../../workspace.json"}),
        origin
    )
    .is_err());
    assert!(invoke(
        &denied_window,
        "research_read_file",
        read_args.clone(),
        origin
    )
    .is_err());
    assert!(invoke(
        &window,
        "research_read_file",
        read_args,
        "https://example.com"
    )
    .is_err());

    // The picker is intentionally bypassed to avoid interacting with the desktop;
    // the actual managed import and binary IPC read still operate on real files.
    let source = temporary.path().join("sample.pdf");
    let bytes = include_bytes!("../../tests/fixtures/mvp.pdf");
    std::fs::write(&source, bytes).unwrap();
    let asset = files.import_pdf(&source).unwrap();
    std::fs::remove_file(&source).unwrap();
    match invoke(
        &window,
        "research_read_pdf",
        json!({"assetId":asset.asset_id}),
        origin,
    )
    .unwrap()
    {
        InvokeResponseBody::Raw(result) => assert_eq!(result, bytes),
        InvokeResponseBody::Json(_) => panic!("PDF IPC must return binary, not JSON"),
    }
    assert_eq!(storage.load().unwrap().unwrap()["revision"], 1);
}

#[test]
fn agent_release_uses_generated_acl_for_both_local_views() {
    let app = mock_builder()
        .manage(agent::AgentState::default())
        .invoke_handler(tauri::generate_handler![agent::agent_release])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for label in ["main", "browser-untrusted"] {
        let window = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
            .build()
            .unwrap();
        let body = json!({"projectId":"p1","conversationId":"c1","domain":"code"});
        assert_eq!(
            invoke(&window, "agent_release", body.clone(), origin).is_ok(),
            label != "browser-untrusted"
        );
        assert!(invoke(&window, "agent_release", body, "https://untrusted.example").is_err());
    }
}

#[test]
fn agent_steer_uses_generated_acl_and_parses_the_expected_turn_id() {
    let app = mock_builder()
        .manage(agent::AgentState::default())
        .invoke_handler(tauri::generate_handler![agent::agent_steer])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for label in ["main", "browser-untrusted"] {
        let window = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
            .build()
            .unwrap();
        let body = json!({"projectId":"p1","conversationId":"c1","domain":"code",
            "threadId":"thread1","expectedTurnId":"turn1","text":"guidance"});
        let error = invoke(&window, "agent_steer", body.clone(), origin)
            .unwrap_err()
            .to_string();
        if label != "browser-untrusted" {
            assert!(
                error.contains("该会话尚未启动"),
                "RPC must reach the command, not fail ACL or field parsing: {error}"
            );
        } else {
            assert!(!error.contains("该会话尚未启动"));
        }
        assert!(invoke(&window, "agent_steer", body, "https://untrusted.example").is_err());
    }
}

#[test]
fn agent_skills_uses_generated_acl_and_rejects_untrusted_webviews() {
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![agent::skills::agent_skills])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for label in ["main", "browser-untrusted"] {
        let window = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
            .build()
            .unwrap();
        let body = json!({"request":{"projectId":"p1","conversationId":"c1","domain":"invalid"}});
        let error = invoke(&window, "agent_skills", body.clone(), origin)
            .unwrap_err()
            .to_string();
        assert_eq!(
            error.contains("未知的 Agent 作用域"),
            label != "browser-untrusted",
            "{error}"
        );
        assert!(invoke(&window, "agent_skills", body, "https://untrusted.example").is_err());
    }
}

#[test]
fn storage_location_commands_are_local_only_and_schedule_without_replacing_services() {
    let temporary = tempfile::tempdir().unwrap();
    let installation = temporary.path().join("install");
    std::fs::create_dir(&installation).unwrap();
    let locator = capsio_core::storage_location::Locator::new(
        installation,
        temporary.path().join("roaming"),
        temporary.path().join("local"),
    );
    let location = locator.prepare().unwrap();
    let app = mock_builder()
        .manage(platform::data_location::DataLocation {
            locator: Some(locator),
            container: location.directory.clone(),
        })
        .manage(agent::AgentState::default())
        .manage(experiments::ExperimentState::new(
            location.directory.join("workspace/experiments"),
        ))
        .invoke_handler(tauri::generate_handler![
            platform::data_location::storage_location,
            platform::data_location::storage_schedule,
            platform::data_location::storage_cancel
        ])
        .build(crate::app_context())
        .unwrap();
    let origin = if cfg!(feature = "custom-protocol") {
        "http://tauri.localhost"
    } else {
        "http://127.0.0.1:1420"
    };
    for label in ["main", "browser-untrusted"] {
        let window = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
            .build()
            .unwrap();
        for command in ["storage_location", "storage_schedule", "storage_cancel"] {
            let body = json!({"directory":temporary.path().join("destination")});
            let result = invoke(&window, command, body.clone(), origin);
            assert_eq!(
                result.is_ok(),
                label != "browser-untrusted",
                "{command} {label}"
            );
            assert!(invoke(&window, command, body, "https://untrusted.example").is_err());
        }
    }
    assert_eq!(
        app.state::<platform::data_location::DataLocation>()
            .container,
        location.directory
    );
}
