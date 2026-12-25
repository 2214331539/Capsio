//! Tauri IPC commands for AI assistant engine lifecycle, threads, turns, approvals, and goals.
use super::*;

#[tauri::command]
pub async fn agent_status(app: tauri::AppHandle) -> Result<EngineStatus, String> {
    blocking(move || {
        let path = process::engine_path().ok();
        let home = codex_home(&app, "status")?;
        let version = path.as_ref().and_then(|p| process::version(p, &home).ok());
        Ok(EngineStatus {
            available: version.is_some(),
            engine_path: path.map(|p| p.display().to_string()),
            version,
        })
    })
    .await
}
#[tauri::command]
pub async fn agent_handshake(app: tauri::AppHandle) -> Result<Value, String> {
    blocking(move || {
        process::exchange(
            &process::engine_path()?,
            &codex_home(&app, "handshake")?,
            protocol::initialize(1, "capsio", "Capsio", env!("CARGO_PKG_VERSION")),
            1,
            HANDSHAKE_BUDGET,
        )
    })
    .await
}
#[tauri::command]
pub async fn agent_domains(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
) -> Result<Vec<DomainBinding>, String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        if !valid_id(&project_id) {
            return Err("项目标识无效。".into());
        }
        Ok(DOMAINS
            .into_iter()
            .map(
                |domain| match resolve_root(&app, &app.state::<AppState>(), &project_id, domain) {
                    Ok(root) => DomainBinding {
                        domain,
                        root: Some(root.display().to_string()),
                        available: true,
                        reason: None,
                    },
                    Err(reason) => DomainBinding {
                        domain,
                        root: None,
                        available: false,
                        reason: Some(reason),
                    },
                },
            )
            .collect())
    })
    .await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Flat IPC fields retain compatibility.
pub async fn agent_start_thread(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    connection: ConnectionInput,
    workspace_root: Option<String>,
    permission: Option<PermissionMode>,
) -> Result<ThreadHandle, String> {
    crate::ipc::trusted(&view)?;
    crate::collaboration::permissions::require_write(
        &app.state::<AppState>().storage,
        &project_id,
        "code",
    )?;
    let owner = view.window().label().to_string();
    blocking(move || {
        let permission = permission.unwrap_or_default();
        let domain = valid_domain(&domain)?;
        let shared = slot(&app, &project_id, &conversation_id)?;
        let mut guard = shared.lock().map_err(|e| e.to_string())?;
        let data = app.state::<AppState>().storage.directory().to_path_buf();
        let root = conversation_root(
            &app,
            &project_id,
            domain,
            &conversation_id,
            workspace_root.as_deref(),
        )?;
        let record = registry::read(&data, &project_id, &conversation_id, domain, &root)?;
        let state = app.state::<AppState>();
        let experiment_id = if domain == "code" {
            crate::experiments::catalog::owner(&state.storage, &state.files, &project_id, &root)?
        } else {
            None
        };
        if record
            .as_ref()
            .and_then(|r| r.experiment_id.as_ref())
            .is_some_and(|id| Some(id) != experiment_id.as_ref())
        {
            return Err(crate::error::AppError::coded(
                crate::error::ErrorKind::Failed,
                "agent.experiment_changed",
                "该会话绑定的实验已移除或更换，请新建会话。",
            )
            .into());
        }
        let connection = connection.as_connection();
        config::prepare(&connection)?;
        // Changing the MCP servers in Settings restarts the engine with them.
        let fp = fingerprint(&connection) ^ mcp_fingerprint(&mcp_servers(&app));
        if let Some(entry) = guard.as_mut() {
            if entry.owner != owner && entry.active_turn.is_some() {
                return Err(crate::error::AppError::coded(
                    crate::error::ErrorKind::Failed,
                    "agent.running_other_window",
                    "此会话正在另一个窗口运行。",
                )
                .into());
            }
            entry.owner = owner.clone();
            if entry.handle.domain != domain || std::path::Path::new(&entry.handle.cwd) != root {
                return Err(crate::error::AppError::coded(
                    crate::error::ErrorKind::Failed,
                    "agent.workspace_changed",
                    "该会话绑定的工作区已变化，请新建会话。",
                )
                .into());
            }
            if entry.session.ensure_alive().is_ok() {
                if entry.fingerprint == fp {
                    if entry.active_turn.is_some() && entry.permission != permission {
                        return Err(crate::error::AppError::coded(
                            crate::error::ErrorKind::Failed,
                            "agent.busy_switch_permission",
                            "请等待当前任务结束后再切换权限。",
                        )
                        .into());
                    }
                    if entry.active_turn.is_none() {
                        if permission != PermissionMode::Full {
                            execution::prepare(&mut entry.session, &root)?;
                        }
                        entry.permission = permission;
                        entry.handle.sandbox = permission.sandbox_kind().into();
                    }
                    let mut handle = entry.handle.clone();
                    handle.fresh_thread = !entry.has_turns;
                    // Read before draining: the snapshot covers prior output and the
                    // following events complete anything that arrived during the read.
                    if entry.has_turns {
                        let response = match entry.session.call(
                            "thread/read",
                            json!({"threadId":handle.thread_id,"includeTurns":true}),
                            HANDSHAKE_BUDGET,
                        ) {
                            Ok(response) => response,
                            Err(error) => {
                                entry.session.terminate();
                                entry.active_turn = None;
                                entry.lease = None;
                                entry.requests.clear();
                                entry.host_requests.clear();
                                return Err(error);
                            }
                        };
                        handle.turns = response["thread"]["turns"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default();
                    }
                    handle.events = entry.collect()?;
                    handle.active_turn_id = entry.active_turn.clone();
                    for request in entry.requests.values() {
                        if !handle
                            .events
                            .iter()
                            .any(|event| event["id"] == request["id"] && event["kind"] == "request")
                        {
                            handle.events.push(request.clone());
                        }
                    }
                    return Ok(handle);
                }
                if entry.active_turn.is_some() {
                    return Err(crate::error::AppError::coded(
                        crate::error::ErrorKind::Failed,
                        "agent.busy_switch_model",
                        "请等待此会话的当前任务结束后再切换模型。",
                    )
                    .into());
                }
            }
        }
        // Only this chat is restarted; other conversations retain their engines.
        *guard = None;
        // Shared SQLite/sandbox files must finish first-time initialization before
        // a second process opens this home. Task execution is outside this gate.
        let (mut session, bridge_handle) = {
            let gate = sandbox_gate(&app, domain)?;
            let _setup = gate.lock().map_err(|e| e.to_string())?;
            let (mut session, bridge_handle) = create_engine(
                &app,
                &project_id,
                domain,
                &conversation_id,
                &root,
                &connection,
            )?;
            if permission != PermissionMode::Full {
                execution::prepare(&mut session, &root)?;
            }
            (session, bridge_handle)
        };
        let earlier_instructions = record.as_ref().map(|r| r.instructions);
        let mut plan = thread_plan(&root, connection.model, domain, record);
        plan.params["modelProvider"] = json!(config::provider_id(&connection));
        let mut extra = custom_instructions(&app.state::<AppState>().storage, &project_id);
        // What the recommendations know of the user and the project, while they are on.
        let background = crate::radar::commands::assistant_context(&app, &project_id);
        if !background.is_empty() {
            extra += &format!("\n\n{background}");
        }
        // A click on such a link in the answer opens the page (blockLink.ts).
        if domain != "inbox" {
            extra += &format!("项目文档：回答里提到本项目的文档页时，写成 [页面标题](capsio://docs/{project_id}/<页面 id>)，用户点了会打开那一页；指向页面里的某一块时在后面加 #<块 id>。");
        }
        if !extra.is_empty() {
            let base = plan.params["developerInstructions"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            plan.params["developerInstructions"] = json!(base + &extra);
        }
        plan.params["approvalPolicy"] = json!(permission.approval_policy());
        plan.params["sandbox"] = json!(permission.sandbox_mode());
        let response = session.call(plan.method, plan.params, THREAD_BUDGET)?;
        let fresh_thread = plan.method == "thread/start";
        let managed_runs = plan.managed_runs;
        let git_tools = plan.git_tools;
        let browser_tools = plan.browser_tools;
        let thread_id = response["thread"]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Agent 返回了空线程标识。")?
            .to_string();
        // A resumed thread keeps the instructions it started with in its history, along with
        // what it said because of them; tell it once what has changed since.
        if !fresh_thread
            && matches!(domain, "code" | "literature")
            && earlier_instructions.is_some_and(|n| n < registry::INSTRUCTIONS)
        {
            let note = json!({"type": "message", "role": "developer",
                "content": [{"type": "input_text", "text": tools::INSTRUCTIONS_UPDATE}]});
            let _ = session.call(
                "thread/inject_items",
                json!({"threadId": thread_id, "items": [note]}),
                THREAD_BUDGET,
            );
        }
        let handle = ThreadHandle {
            paper_tools: plan.paper_tools,
            browser_tools,
            experiment_id,
            thread_id,
            conversation_id: conversation_id.clone(),
            domain: domain.into(),
            project_id: project_id.clone(),
            cwd: root.display().to_string(),
            model: connection.model.into(),
            model_provider: "capsio".into(),
            instruction_sources: Vec::new(),
            sandbox: sandbox_type(&response),
            turns: response["thread"]["turns"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
            active_turn_id: None,
            fresh_thread,
            events: Vec::new(),
        };
        registry::write(
            &data,
            &handle,
            !handle.turns.is_empty(),
            managed_runs,
            git_tools,
            browser_tools,
        )?;
        *guard = Some(SessionEntry {
            permission,
            owner,
            session,
            fingerprint: fp,
            has_turns: !handle.turns.is_empty(),
            handle: handle.clone(),
            active_turn: None,
            requests: HashMap::new(),
            lease: None,
            managed_runs,
            git_tools,
            browser_tools,
            host_requests: HashMap::new(),
            host_events: Vec::new(),
            scratch: None,
            ended_turns: Vec::new(),
            _bridge: bridge_handle,
        });
        Ok(handle)
    })
    .await
}

/// The reasoning efforts the engine takes (ReasoningEffort in the app-server protocol).
const REASONING_EFFORTS: [&str; 5] = ["minimal", "low", "medium", "high", "xhigh"];
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Existing flat IPC fields plus optional images.
pub async fn agent_start_turn(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    thread_id: String,
    text: String,
    images: Option<Vec<ImageInput>>,
    permission: Option<PermissionMode>,
    skills: Option<Vec<skills::SkillRef>>,
    place: Option<place::TurnPlace>,
    effort: Option<String>,
) -> Result<TurnHandle, String> {
    crate::ipc::trusted(&view)?;
    // How hard the model thinks, for this turn and the ones after it; null leaves it to the
    // model's default (the composer's "自动").
    let effort = effort.filter(|value| REASONING_EFFORTS.contains(&value.as_str()));
    crate::collaboration::permissions::require_write(
        &app.state::<AppState>().storage,
        &project_id,
        "code",
    )?;
    blocking(move || {
    let around = if project_id == INBOX { None } else { Some(place::surroundings(&app, &project_id)?) };
    with_entry(&app,&project_id,&domain,&conversation_id,|entry| {
        entry.validate(&thread_id)?;
        let mut input = turn_input(&text, images.unwrap_or_default())?;
        if entry.active_turn.is_some() { return Err("此会话已有任务正在运行。".into()); }
        let permission = permission.unwrap_or_default();
        let full_access = permission == PermissionMode::Full;
        // The turn works where the person is; tools, skills and the lease stay with the chat's folder.
        let bound = std::path::Path::new(&entry.handle.cwd);
        let state = app.state::<AppState>();
        let plan = around.as_ref().filter(|_| entry.handle.domain != "inbox").map(|around| {
            place::plan_for(around, &entry.handle, place.as_ref(), full_access, |path| crate::git::protect_internal_data(&state.storage, path).is_err())
        });
        let root = plan.as_ref().map_or(bound, |plan| plan.root.as_path());
        let scratch = scratch::Scratch::new(&app.state::<crate::platform::data_location::DataLocation>().container, &project_id, &conversation_id)?;
        if let Some(plan) = &plan { input.push(json!({"type":"text","text":plan.context,"text_elements":[]})); }
        input.push(json!({"type":"text","text":scratch.instruction_for(full_access),"text_elements":[]}));
        if full_access {
            input.push(json!({"type":"text","text":tools::full_access_turn_note(),"text_elements":[]}));
        }
        let input = skills::append(&mut entry.session, bound, input, skills.unwrap_or_default())?;
        if permission != PermissionMode::Full { execution::prepare(&mut entry.session, root)?; }
        entry.permission = permission;
        entry.handle.sandbox = permission.sandbox_kind().into();
        let lease = crate::code::Lease::agent(std::path::Path::new(&entry.handle.cwd))?;
        // Protect against an uncertain turn/start outcome: do not retry this text automatically.
        registry::write(app.state::<AppState>().storage.directory(),&entry.handle,true,entry.managed_runs,entry.git_tools,entry.browser_tools)?;
        let had_turns = entry.has_turns;
        entry.lease = Some(lease);
        entry.has_turns = true;
        entry.active_turn = Some("starting".into());
        let sandbox = if matches!(permission, PermissionMode::Full | PermissionMode::ReadOnly) { permission.sandbox(root) } else {
            match &plan {
                Some(plan) => execution::policy_for(plan.writable.iter().map(PathBuf::as_path).chain([root, scratch.path()])),
                None => execution::policy(root, Some(scratch.path())),
            }
        };
        entry.scratch = Some(scratch);
        let response = match entry.session.call("turn/start",json!({"threadId":thread_id,"cwd":execution::canonical_path(root),"approvalPolicy":permission.approval_policy(),"sandboxPolicy":sandbox,"input":input,"effort":effort}),TURN_BUDGET) {
            Ok(response) => response,
            Err(error) => {
                // Refused outright, no turn began: a thread that never had one stays new, so
                // reopening starts it afresh instead of resuming a thread with nothing in it.
                if entry.session.answered() && !had_turns {
                    entry.has_turns = false;
                    let _ = registry::write(app.state::<AppState>().storage.directory(),&entry.handle,false,entry.managed_runs,entry.git_tools,entry.browser_tools);
                }
                // The request may have reached Codex. Stop this process rather than
                // automatically sending a duplicate turn or leaving an invisible job.
                entry.session.terminate();
                entry.scratch = None;
                entry.active_turn = None;
                entry.lease = None;
                entry.requests.clear();
                return Err(error);
            }
        };
        let Some(id) = response["turn"]["id"].as_str().filter(|s|!s.is_empty()).map(str::to_string) else {
            entry.session.terminate(); entry.active_turn=None; entry.lease=None; entry.scratch=None;
            return Err("Agent 返回了空 turn 标识。".into());
        };
        entry.active_turn = Some(id.clone());
        let status = response["turn"]["status"].clone();
        if matches!(status.as_str(), Some("completed" | "failed" | "interrupted")) { entry.active_turn=None; entry.lease=None; entry.scratch=None; }
        Ok(TurnHandle { turn_id:id,status,events:entry.collect()? })
    })}).await
}
#[tauri::command]
pub async fn agent_steer<R: tauri::Runtime>(
    view: tauri::Webview<R>,
    project_id: String,
    domain: String,
    conversation_id: String,
    thread_id: String,
    expected_turn_id: String,
    text: String,
) -> Result<Value, String> {
    crate::ipc::trusted(&view)?;
    let app = view.app_handle().clone();
    blocking(move || {
        with_entry(&app, &project_id, &domain, &conversation_id, |entry| {
            entry.validate(&thread_id)?;
            if text.trim().is_empty() || text.len() > 100_000 {
                return Err("任务内容无效或过长。".into());
            }
            if entry.active_turn.as_deref() != Some(expected_turn_id.as_str()) {
                return Err("此任务已结束或 turn 标识不匹配。".into());
            }
            entry.session.call(
                "turn/steer",
                json!({"threadId":thread_id,"expectedTurnId":expected_turn_id,
                    "input":[{"type":"text","text":text,"text_elements":[]}]}),
                HANDSHAKE_BUDGET,
            )
        })
    })
    .await
}
#[tauri::command]
pub async fn agent_events(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    thread_id: String,
) -> Result<Vec<Value>, String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        with_entry(&app, &project_id, &domain, &conversation_id, |entry| {
            entry.validate(&thread_id)?;
            entry.collect()
        })
    })
    .await
}
#[tauri::command]
pub async fn agent_interrupt(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    thread_id: String,
    turn_id: String,
) -> Result<(), String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        with_entry(&app, &project_id, &domain, &conversation_id, |entry| {
            entry.validate(&thread_id)?;
            if entry.active_turn.as_deref() != Some(turn_id.as_str()) {
                return Err("此任务已结束或 turn 标识不匹配。".into());
            }
            entry.session.call(
                "turn/interrupt",
                json!({"threadId":thread_id,"turnId":turn_id}),
                HANDSHAKE_BUDGET,
            )?;
            // Acknowledge only; turn/completed is the authoritative terminal event.
            Ok(())
        })
    })
    .await
}
/// The conversation's goal (Codex /goal): `get` reads it, `set` changes its objective, status
/// or token budget, `clear` removes it. While a goal is active the engine takes further turns
/// on its own whenever the thread is idle; their events arrive like any other turn's.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Flat IPC fields, as the other agent commands.
pub async fn agent_goal(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    thread_id: String,
    action: String,
    objective: Option<String>,
    status: Option<String>,
    token_budget: Option<i64>,
) -> Result<Value, String> {
    crate::ipc::trusted(&view)?;
    if objective
        .as_ref()
        .is_some_and(|text| text.trim().is_empty() || text.len() > 4000)
    {
        return Err("目标内容无效或过长。".into());
    }
    if status
        .as_deref()
        .is_some_and(|value| !["active", "paused", "complete"].contains(&value))
    {
        return Err("目标状态无效。".into());
    }
    blocking(move || {
        with_entry(&app, &project_id, &domain, &conversation_id, |entry| {
            entry.validate(&thread_id)?;
            let (method, params) = match action.as_str() {
                "get" => ("thread/goal/get", json!({"threadId": thread_id})),
                "clear" => ("thread/goal/clear", json!({"threadId": thread_id})),
                "set" => {
                    let mut params = json!({"threadId": thread_id});
                    if let Some(objective) = &objective {
                        params["objective"] = json!(objective.trim());
                    }
                    if let Some(status) = &status {
                        params["status"] = json!(status);
                    }
                    if let Some(budget) = token_budget {
                        params["tokenBudget"] = if budget > 0 {
                            json!(budget)
                        } else {
                            Value::Null
                        };
                    }
                    ("thread/goal/set", params)
                }
                _ => return Err("未知的目标操作。".into()),
            };
            entry.session.call(method, params, HANDSHAKE_BUDGET)
        })
    })
    .await
}
/// Drops a turn and everything after it from the thread's history, so a question
/// can be asked again (regenerate) or replaced (edit). Files stay as they are.
#[tauri::command]
pub async fn agent_revert(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    thread_id: String,
    before_turn_id: String,
) -> Result<(), String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        with_entry(&app, &project_id, &domain, &conversation_id, |entry| {
            entry.validate(&thread_id)?;
            if entry.active_turn.is_some() {
                return Err("任务进行中，结束后再重新生成。".into());
            }
            entry.session.call(
                "thread/revert",
                json!({"threadId":thread_id,"beforeTurnId":before_turn_id}),
                THREAD_BUDGET,
            )?;
            Ok(())
        })
    })
    .await
}
#[tauri::command]
pub async fn agent_respond(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    conversation_id: String,
    id: Value,
    result: Value,
) -> Result<(), String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        let pending = with_entry(&app, &project_id, &domain, &conversation_id, |entry| {
            if !result.is_object() || !entry.requests.contains_key(&id.to_string()) {
                return Err("审批请求已失效或不属于此会话。".into());
            }
            if let Some(event) = entry.host_requests.get(&id.to_string()).cloned() {
                if !matches!(
                    result["decision"].as_str(),
                    Some("accept" | "acceptForSession" | "decline" | "cancel")
                ) {
                    return Err("该操作只能批准、拒绝或中止。".into());
                }
                entry.host_requests.remove(&id.to_string());
                entry.requests.remove(&id.to_string());
                return Ok(Some(event));
            }
            entry.session.respond(&id, result.clone())?;
            entry.requests.remove(&id.to_string());
            Ok(None)
        })?;
        if let Some(event) = pending {
            if docs::writes(&event["params"]["tool"]) {
                docs::complete(&app, &project_id, &domain, &conversation_id, event, &result)?;
            } else if notes::writes(&event["params"]["tool"]) {
                notes::complete(&app, &project_id, &domain, &conversation_id, event, &result)?;
            } else {
                tools::complete_git(&app, &project_id, &domain, &conversation_id, event, &result)?;
            }
        }
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn agent_release<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    view: tauri::Webview<R>,
    project_id: String,
    domain: String,
    conversation_id: String,
) -> Result<(), String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        valid_domain(&domain)?;
        let shared = app
            .state::<AgentState>()
            .slot(&project_id, &conversation_id)?;
        let mut guard = shared.lock().map_err(|e| e.to_string())?;
        if let Some(entry) = guard.as_ref() {
            if entry.handle.domain != domain || entry.active_turn.is_some() {
                return Err("请先中止并等待此会话任务结束。".into());
            }
        }
        *guard = None;
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn agent_windows_sandbox_setup(
    app: tauri::AppHandle,
    view: tauri::Webview,
    project_id: String,
    domain: String,
    connection: ConnectionInput,
) -> Result<SandboxSetupHandle, String> {
    crate::ipc::trusted(&view)?;
    blocking(move || {
        let domain = valid_domain(&domain)?;
        let root = resolve_root(&app, &app.state::<AppState>(), &project_id, domain)?;
        let gate = sandbox_gate(&app, domain)?;
        let _setup = gate.lock().map_err(|e| e.to_string())?;
        let (mut session, _bridge) = create_engine(
            &app,
            &project_id,
            domain,
            "sandbox",
            &root,
            &connection.as_connection(),
        )?;
        execution::prepare(&mut session, &root)?;
        Ok(SandboxSetupHandle {
            started: true,
            status: "setupCompleted".into(),
        })
    })
    .await
}
