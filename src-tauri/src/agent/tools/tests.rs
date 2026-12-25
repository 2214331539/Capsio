use super::dispatch::{check_run, execute, queue_git};
use super::*;
use crate::experiments::ExperimentState;
use capsio_core::{research::ResearchFiles, storage::Storage};
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

struct Provider(std::process::Child);
impl Drop for Provider {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn real_codex_accepts_image_and_browser_tools_in_a_literature_thread() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::os::windows::process::CommandExt;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("papers");
    let home = temp.path().join("engine");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let skill_dir = root.join(".agents/skills/capsio-visual-fixture");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(skill_dir.join("SKILL.md"), "---\nname: capsio-visual-fixture\ndescription: Inspect image fixture\n---\ncapsio-skill-marker-2026\n").unwrap();
    let mut command = Command::new("node");
    command
        .args([
            "--input-type=module",
            "-e",
            include_str!("../../../../scripts/fixtures/experiment-provider.mjs"),
        ])
        .env("CAPSIO_FIXTURE_TOOL", "capsio_browser_tabs")
        .env("CAPSIO_FIXTURE_COMMAND", "{}")
        .env("CAPSIO_FIXTURE_REQUIRE_IMAGE", "1")
        .env("CAPSIO_FIXTURE_REQUIRE_SKILL", "capsio-skill-marker-2026")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let mut provider = Provider(command.spawn().unwrap());
    let mut endpoint = String::new();
    BufReader::new(provider.0.stdout.take().unwrap())
        .read_line(&mut endpoint)
        .unwrap();
    let connection = config::Connection {
        endpoint: endpoint.trim(),
        model: "fixture-model",
        provider: "openai",
        api_key: Some("fixture-key"),
    };
    let args = config::arguments(&connection).unwrap();
    let mut session = EngineSession::start_with_events(
        &process::engine_path().unwrap(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        &home,
        &root,
        &config::environment(&connection),
        None,
    )
    .unwrap();
    let thread = session.call("thread/start", json!({"cwd":root,"model":"fixture-model","modelProvider":"capsio","sandbox":"workspace-write","approvalPolicy":"on-request","dynamicTools":specifications_for("literature")}), THREAD_BUDGET).unwrap();
    let listing = session
        .call(
            "skills/list",
            json!({"cwds":[root],"forceReload":true}),
            HANDSHAKE_BUDGET,
        )
        .unwrap();
    let skill = listing["data"][0]["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|skill| skill["name"] == "capsio-visual-fixture")
        .unwrap();
    let selected: skills::SkillRef =
        serde_json::from_value(json!({"name":skill["name"],"path":skill["path"]})).unwrap();
    for permission in [PermissionMode::Full, PermissionMode::Ask] {
        let image = ImageInput {
            mime_type: "image/png".into(),
            data: STANDARD.encode(include_bytes!("../../../icons/32x32.png")),
        };
        let input = skills::append(
            &mut session,
            &root,
            turn_input("inspect image and browser", vec![image]).unwrap(),
            vec![selected.clone()],
        )
        .unwrap();
        let turn = session.call("turn/start", json!({"threadId":thread["thread"]["id"],"approvalPolicy":permission.approval_policy(),"sandboxPolicy":permission.sandbox(&root),"input":input}), TURN_BUDGET).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut called = false;
        'turn: loop {
            assert!(
                std::time::Instant::now() < deadline,
                "image/browser protocol cycle timed out"
            );
            for event in session.take_pending() {
                if event["method"] == "item/tool/call" {
                    assert_eq!(event["params"]["tool"], "capsio_browser_tabs");
                    called = true;
                    session.respond(&event["id"], json!({"success":true,"contentItems":[{"type":"inputText","text":"{\"tabs\":[]}"}]})).unwrap();
                }
                if event["method"] == "turn/completed" {
                    assert_eq!(event["params"]["turn"]["id"], turn["turn"]["id"]);
                    assert_eq!(event["params"]["turn"]["status"], "completed", "{event}");
                    if permission == PermissionMode::Full {
                        assert!(called, "browser tool was not called");
                    }
                    break 'turn;
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let resumed = session
            .call(
                "thread/resume",
                json!({"threadId":thread["thread"]["id"],"cwd":root}),
                THREAD_BUDGET,
            )
            .unwrap();
        assert_eq!(resumed["thread"]["id"], thread["thread"]["id"]);
        assert_eq!(resumed["approvalPolicy"], permission.approval_policy());
        assert_eq!(
            resumed["sandbox"]["type"],
            permission.sandbox(&root)["type"]
        );
    }
}

#[test]
fn real_codex_git_tool_waits_for_inline_approval_and_keeps_rejected_changes_unstaged() {
    for (permission, accept) in [
        (PermissionMode::Ask, false),
        (PermissionMode::Ask, true),
        (PermissionMode::Full, true),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let storage = Arc::new(Storage::open(temp.path().join("data")).unwrap());
        let files = Arc::new(ResearchFiles::new(storage.directory().to_path_buf()));
        let root = files.project_root("p1", None).unwrap();
        let mut data = capsio_core::workspace::empty();
        data["projects"] = json!([{"id":"p1","name":"fixture","space":"personal","question":"test","createdAt":"2026-10-02"}]);
        data["revision"] = json!(1);
        storage.save(data, 0).unwrap();
        let mut git = crate::research::git_command(&root).unwrap();
        git.args(["init"]);
        assert!(crate::research::bounded_git_full(git).unwrap().0.success());
        std::fs::write(root.join("train.py"), "print(1)\n").unwrap();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                storage: storage.clone(),
                files,
                legacy: temp.path().join("legacy"),
            })
            .manage(AgentState::default())
            .build(crate::app_context())
            .unwrap();
        let mut command = Command::new("node");
        command
            .args([
                "--input-type=module",
                "-e",
                include_str!("../../../../scripts/fixtures/experiment-provider.mjs"),
            ])
            .env("CAPSIO_FIXTURE_TOOL", "capsio_git_action")
            .env(
                "CAPSIO_FIXTURE_COMMAND",
                json!({"kind":"stage","path":"train.py"}).to_string(),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let mut provider = Provider(command.spawn().unwrap());
        let mut endpoint = String::new();
        BufReader::new(provider.0.stdout.take().unwrap())
            .read_line(&mut endpoint)
            .unwrap();
        let connection = config::Connection {
            endpoint: endpoint.trim(),
            model: "fixture-model",
            provider: "openai",
            api_key: Some("fixture-not-a-secret"),
        };
        let args = config::arguments(&connection).unwrap();
        let home = storage.directory().join("agent/code");
        std::fs::create_dir_all(&home).unwrap();
        let mut session = EngineSession::start_with_events(
            &process::engine_path().unwrap(),
            &args.iter().map(String::as_str).collect::<Vec<_>>(),
            &home,
            &root,
            &config::environment(&connection),
            None,
        )
        .unwrap();
        let thread = session.call("thread/start", json!({"cwd":root,"model":"fixture-model","modelProvider":"capsio","sandbox":"workspace-write","approvalPolicy":"on-request","dynamicTools":specifications()}), THREAD_BUDGET).unwrap();
        let handle = ThreadHandle {
            paper_tools: false,
            browser_tools: false,
            experiment_id: None,
            thread_id: thread["thread"]["id"].as_str().unwrap().into(),
            conversation_id: "chat1".into(),
            domain: "code".into(),
            project_id: "p1".into(),
            cwd: root.display().to_string(),
            model: "fixture-model".into(),
            model_provider: "capsio".into(),
            instruction_sources: vec![],
            sandbox: "workspaceWrite".into(),
            turns: vec![],
            active_turn_id: None,
            fresh_thread: true,
            events: vec![],
        };
        let turn = session.call("turn/start", json!({"threadId":handle.thread_id,"input":[{"type":"text","text":"stage train.py","text_elements":[]}]}), TURN_BUDGET).unwrap();
        let slot = app.state::<AgentState>().slot("p1", "chat1").unwrap();
        *slot.lock().unwrap() = Some(SessionEntry {
            permission,
            owner: "main".into(),
            browser_tools: false,
            session,
            fingerprint: 0,
            handle,
            active_turn: Some(turn["turn"]["id"].as_str().unwrap().into()),
            has_turns: true,
            requests: HashMap::new(),
            lease: Some(crate::code::Lease::agent(&root).unwrap()),
            managed_runs: true,
            git_tools: true,
            host_requests: HashMap::new(),
            host_events: vec![],
            scratch: None,
            ended_turns: vec![],
            _bridge: None,
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut completed = false;
        let mut approved = false;
        while !completed {
            assert!(
                std::time::Instant::now() < deadline,
                "Git tool cycle timed out"
            );
            let events = with_entry(app.handle(), "p1", "code", "chat1", |entry| {
                Ok(entry.session.take_pending())
            })
            .unwrap();
            for event in events {
                if event["method"] == "item/tool/call" {
                    let automatic =
                        queue_git(app.handle(), "p1", "code", "chat1", &event).unwrap();
                    assert_eq!(
                        crate::research::git_status(&root).unwrap()[0].status,
                        "??",
                        "No mutation before approval"
                    );
                    let pending = if let Some(pending) = automatic {
                        assert_eq!(permission, PermissionMode::Full);
                        with_entry(app.handle(), "p1", "code", "chat1", |entry| {
                            assert!(entry.host_events.is_empty());
                            assert!(entry.host_requests.is_empty());
                            Ok(())
                        })
                        .unwrap();
                        pending
                    } else {
                        let approval =
                            with_entry(app.handle(), "p1", "code", "chat1", |entry| {
                                Ok(entry.host_events.pop().unwrap())
                            })
                            .unwrap();
                        assert_eq!(approval["method"], "capsio/git/requestApproval");
                        with_entry(app.handle(), "p1", "code", "chat1", |entry| {
                            Ok(entry
                                .host_requests
                                .remove(&approval["id"].to_string())
                                .unwrap())
                        })
                        .unwrap()
                    };
                    complete_git(
                        app.handle(),
                        "p1",
                        "code",
                        "chat1",
                        pending,
                        &json!({"decision":if accept {"accept"} else {"decline"}}),
                    )
                    .unwrap();
                    approved = true;
                    assert_eq!(
                        crate::research::git_status(&root).unwrap()[0].status,
                        if accept { "A " } else { "??" }
                    );
                }
                if event["method"] == "turn/completed" {
                    assert_eq!(event["params"]["turn"]["status"], "completed");
                    assert!(event["params"]["turn"]["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["text"]
                            .as_str()
                            .is_some_and(|text| text.contains("Tool result received"))));
                    completed = true;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(approved);
    }
}

#[test]
fn real_codex_calls_native_tools_and_receives_sandboxed_logs_and_results() {
    let temp = tempfile::tempdir().unwrap();
    let storage = Arc::new(Storage::open(temp.path().join("data")).unwrap());
    let files = Arc::new(ResearchFiles::new(storage.directory().to_path_buf()));
    let root = files.project_root("p1", None).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let mut data = capsio_core::workspace::empty();
    data["projects"] = json!([{"id":"p1","name":"fixture","space":"personal","question":"test","createdAt":"2026-10-02"}]);
    data["revision"] = json!(1);
    storage.save(data, 0).unwrap();
    let app = tauri::test::mock_builder()
        .manage(AppState {
            storage: storage.clone(),
            files,
            legacy: temp.path().join("legacy"),
        })
        .manage(ExperimentState::new(
            storage.directory().join("experiments"),
        ))
        .build(crate::app_context())
        .unwrap();
    let executable = std::env::var("SystemRoot").unwrap()
        + "/System32/WindowsPowerShell/v1.0/powershell.exe";
    let start_args = json!({"name":"AI fixture","executable":executable,"args":["-NoProfile","-NonInteractive","-Command","$ErrorActionPreference='Stop'; Write-Output 'begin'; Start-Sleep -Milliseconds 1200; Set-Content -LiteralPath (Join-Path $env:CAPSIO_RUN_DIR 'metrics.json') -Value '{\"accuracy\":0.9}' -Encoding Ascii; Write-Output 'finished'"],"cwd":"."});
    let mut provider = Provider(
        Command::new("node")
            .args([
                "--input-type=module",
                "-e",
                include_str!("../../../../scripts/fixtures/experiment-provider.mjs"),
            ])
            .env("CAPSIO_FIXTURE_COMMAND", start_args.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap(),
    );
    let mut endpoint = String::new();
    BufReader::new(provider.0.stdout.take().unwrap())
        .read_line(&mut endpoint)
        .unwrap();
    let connection = config::Connection {
        endpoint: endpoint.trim(),
        model: "fixture-model",
        provider: "openai",
        api_key: Some("fixture-not-a-secret"),
    };
    let args = config::arguments(&connection).unwrap();
    let home = storage.directory().join("agent/code");
    std::fs::create_dir_all(&home).unwrap();
    let mut session = EngineSession::start_with_events(
        &process::engine_path().unwrap(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        &home,
        &root,
        &config::environment(&connection),
        None,
    )
    .unwrap();
    execution::prepare(&mut session, &root).unwrap();
    let thread = session.call("thread/start",json!({"cwd":root,"model":"fixture-model","modelProvider":"capsio","sandbox":"workspace-write","approvalPolicy":"on-request","dynamicTools":specifications()}),THREAD_BUDGET).unwrap();
    let handle = ThreadHandle {
        paper_tools: false,
        browser_tools: false,
        experiment_id: None,
        thread_id: thread["thread"]["id"].as_str().unwrap().into(),
        conversation_id: "chat1".into(),
        domain: "code".into(),
        project_id: "p1".into(),
        cwd: root.display().to_string(),
        model: "fixture-model".into(),
        model_provider: "capsio".into(),
        instruction_sources: vec![],
        sandbox: "workspaceWrite".into(),
        turns: vec![],
        active_turn_id: None,
        fresh_thread: true,
        events: vec![],
    };
    let turn=session.call("turn/start",json!({"threadId":handle.thread_id,"input":[{"type":"text","text":"Run and report observed metrics","text_elements":[]}],"sandboxPolicy":execution::policy(&root,None)}),TURN_BUDGET).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(45);
    let mut answer = String::new();
    let mut run_id = None;
    let mut finished = false;
    while !finished {
        assert!(
            std::time::Instant::now() < deadline,
            "native tool cycle timed out"
        );
        for event in session.take_pending() {
            if event["method"] == "item/tool/call" {
                assert_eq!(event["params"]["threadId"], handle.thread_id);
                assert_eq!(event["params"]["turnId"], turn["turn"]["id"]);
                let result = execute(
                    app.handle(),
                    &handle,
                    PermissionMode::Auto,
                    &event["params"],
                )
                .unwrap();
                if event["params"]["tool"] == "capsio_start_run" {
                    let same = execute(
                        app.handle(),
                        &handle,
                        PermissionMode::Auto,
                        &event["params"],
                    )
                    .unwrap();
                    assert_eq!(result["run"]["id"], same["run"]["id"]);
                    let mut changed = event["params"].clone();
                    changed["arguments"]["name"] = json!("different");
                    assert!(
                        execute(app.handle(), &handle, PermissionMode::Auto, &changed).is_err()
                    );
                    run_id = result["run"]["id"].as_str().map(str::to_string);
                }
                session.respond(&event["id"],json!({"success":true,"contentItems":[{"type":"inputText","text":result.to_string()}]})).unwrap();
            }
            if event["method"] == "turn/completed" {
                assert_eq!(event["params"]["turn"]["status"], "completed");
                answer = event["params"]["turn"]["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|item| item["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                finished = true;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(answer.contains("Observed accuracy=0.9"), "{answer}");
    assert!(answer.contains("finished"), "{answer}");
    let id = run_id.unwrap();
    let run = app.state::<ExperimentState>().run(&id).unwrap();
    assert_eq!(run.source.as_ref().unwrap().conversation_id, "chat1");
    assert_eq!(run.permission, "workspace-write");
    let mut other = handle.clone();
    other.project_id = "p2".into();
    assert!(check_run(&app.state::<ExperimentState>(), &id, &other).is_err());
    let mut literature = handle.clone();
    literature.domain = "literature".into();
    assert!(execute(
        app.handle(),
        &literature,
        PermissionMode::Auto,
        &json!({"tool":"capsio_start_run","arguments":start_args})
    )
    .is_err());
    assert!(execute(
        app.handle(),
        &handle,
        PermissionMode::Auto,
        &json!({"tool":"capsio_read_result","arguments":{"runId":id,"path":"../record.json"}})
    )
    .is_err());
    drop(session);
    let mut restored = EngineSession::start_with_events(
        &process::engine_path().unwrap(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        &home,
        &root,
        &config::environment(&connection),
        None,
    )
    .unwrap();
    restored
        .call(
            "thread/resume",
            json!({"threadId":handle.thread_id}),
            THREAD_BUDGET,
        )
        .unwrap();
    restored.call("turn/start",json!({"threadId":handle.thread_id,"input":[{"type":"text","text":"confirm results","text_elements":[]}]}),TURN_BUDGET).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let events = restored.take_pending();
        if events.iter().any(|e| e["method"] == "turn/completed") {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "resumed turn timed out"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn real_codex_takes_the_instructions_update_into_a_thread() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("code");
    let home = temp.path().join("engine");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let connection = config::Connection {
        endpoint: "http://127.0.0.1:9/v1",
        model: "fixture-model",
        provider: "openai",
        api_key: Some("fixture-key"),
    };
    let args = config::arguments(&connection).unwrap();
    let mut session = EngineSession::start_with_events(
        &process::engine_path().unwrap(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        &home,
        &root,
        &config::environment(&connection),
        None,
    )
    .unwrap();
    let thread = session.call("thread/start", json!({"cwd":root,"model":"fixture-model","modelProvider":"capsio","sandbox":"workspace-write","approvalPolicy":"on-request","dynamicTools":specifications()}), THREAD_BUDGET).unwrap();
    let note = json!({"type": "message", "role": "developer",
        "content": [{"type": "input_text", "text": INSTRUCTIONS_UPDATE}]});
    session
        .call(
            "thread/inject_items",
            json!({"threadId": thread["thread"]["id"], "items": [note]}),
            THREAD_BUDGET,
        )
        .unwrap();
}
