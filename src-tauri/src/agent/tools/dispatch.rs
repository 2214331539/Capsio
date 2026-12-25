//! Host tool execution, dispatch routing, and inline Git approval completion.

use super::super::*;
use crate::experiments::{self, Configuration, ExperimentState, RunSource};
use std::path::Path;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartArgs {
    name: String,
    executable: String,
    args: Vec<String>,
    cwd: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunArgs {
    run_id: String,
    #[serde(default)]
    wait_seconds: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResultArgs {
    run_id: String,
    path: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GitQuery {
    path: Option<String>,
    #[serde(default)]
    staged: bool,
}

pub(super) fn check_run(
    state: &ExperimentState,
    id: &str,
    handle: &ThreadHandle,
) -> Result<experiments::Run, String> {
    let run = state.run(id)?;
    if run.project != handle.project_id {
        return Err("运行不属于此项目。".into());
    }
    let root = Path::new(&handle.cwd);
    let current = Path::new(&run.directory)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !current.starts_with(root) {
        return Err("运行不属于此会话绑定的代码目录。".into());
    }
    if let Some(source) = &run.source {
        if Path::new(&source.workspace_root) != root {
            return Err("运行的工作区绑定已变化。".into());
        }
    }
    Ok(run)
}

fn tail(value: String, max: usize) -> String {
    if value.len() <= max {
        return value;
    }
    let mut start = value.len() - max;
    while !value.is_char_boundary(start) {
        start += 1;
    }
    format!("[仅返回末尾 {max} 字节]\n{}", &value[start..])
}

pub(super) fn execute<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    handle: &ThreadHandle,
    permission: PermissionMode,
    params: &Value,
) -> Result<Value, String> {
    if handle.domain != "code" {
        return Err("正式实验工具仅适用于代码工作区会话。".into());
    }
    let storage = app.state::<AppState>();
    let current = crate::git::resolve(
        &storage.storage,
        &storage.files,
        &handle.project_id,
        Some(&handle.cwd),
    )?;
    if current != Path::new(&handle.cwd) {
        return Err("代码工作区已变化，请新建会话。".into());
    }
    let state = app.state::<ExperimentState>();
    let args = params["arguments"].clone();
    match params["tool"].as_str().ok_or("工具名称缺失。")? {
        "capsio_git_status" => {
            let query: GitQuery = serde_json::from_value(args).map_err(|e| e.to_string())?;
            let repository = crate::git::repository_for(&storage.storage, &current).ok();
            let target = if let Some(repo) = repository.as_ref().filter(|repo| **repo != current) {
                if permission == PermissionMode::Full {
                    repo.as_path()
                } else {
                    return Err("当前目录位于 Git 仓库子目录下；可切换到「完全访问」或直接通过 shell 执行 git status，或在 Git 页选择仓库根目录。".into());
                }
            } else {
                current.as_path()
            };
            Ok(
                json!({"git":crate::git::inspect_project(&storage.storage,target)?,"diff":query.path.map(|path|crate::git::diff(target,&path,query.staged,None)).transpose()?}),
            )
        }
        "capsio_start_run" => {
            let mut input: StartArgs = serde_json::from_value(args).map_err(|e| e.to_string())?;
            let call_id = params["callId"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 200)
                .ok_or("工具调用标识无效。")?;
            let source = RunSource {
                conversation_id: handle.conversation_id.clone(),
                thread_id: handle.thread_id.clone(),
                turn_id: params["turnId"].as_str().ok_or("任务标识缺失。")?.into(),
                call_id: call_id.into(),
                workspace_root: handle.cwd.clone(),
            };
            let copy = app.clone();
            let experiment = crate::experiments::catalog::owner(
                &storage.storage,
                &storage.files,
                &handle.project_id,
                &current,
            )?;
            let data = storage.storage.load()?.ok_or("项目不存在。")?;
            let binding = data["experiments"].as_array().and_then(|items| {
                items
                    .iter()
                    .find(|e| e["id"].as_str() == experiment.as_deref())
            });
            let interpreter = crate::experiments::python::execution_interpreter(
                &storage.storage,
                &current,
                binding,
                &mut input.executable,
            )?;
            let environment =
                crate::experiments::python::environment(&storage.storage, interpreter.as_ref())?;
            let run = state.start_with_mode(
                handle.project_id.clone(),
                current,
                Configuration {
                    id: format!("agent:{call_id}"),
                    name: input.name,
                    executable: input.executable,
                    args: input.args,
                    cwd: input.cwd,
                },
                crate::experiments::RunOptions {
                    source: Some(source),
                    sink: Some(Arc::new(move |value| {
                        let _ = copy.emit("experiment-event", value);
                    })),
                    experiment_id: experiment,
                    environment: Some(crate::experiments::RunEnvironment {
                        trusted: permission == PermissionMode::Full,
                        variables: environment,
                        interpreter,
                    }),
                },
            )?;
            let _ = app.emit("experiment-event", json!({"runId":run.id}));
            Ok(
                json!({"run":run,"artifactEnvironment":"CAPSIO_RUN_DIR","runningIndependently":true}),
            )
        }
        "capsio_list_runs" => {
            if args != json!({}) {
                return Err("此工具不接受参数。".into());
            }
            let data = app
                .state::<AppState>()
                .storage
                .load()?
                .ok_or("项目不存在。")?;
            let owner = crate::experiments::catalog::owner(
                &storage.storage,
                &storage.files,
                &handle.project_id,
                &current,
            )?;
            let configs = data["experiments"]
                .as_array()
                .and_then(|items| items.iter().find(|p| p["id"].as_str() == owner.as_deref()))
                .map(|p| p["runConfigurations"].clone())
                .unwrap_or(json!([]));
            let runs: Vec<_> = state
                .entries_for_tools(&handle.project_id)?
                .into_iter()
                .filter(|r| check_run(&state, &r.id, handle).is_ok())
                .collect();
            let environment = data["experiments"]
                .as_array()
                .and_then(|items| items.iter().find(|e| e["id"].as_str() == owner.as_deref()))
                .map(|e| e["python"].clone());
            Ok(json!({"runs":runs,"configurations":configs,"pythonEnvironment":environment}))
        }
        "capsio_run_status" => {
            let input: RunArgs = serde_json::from_value(args).map_err(|e| e.to_string())?;
            if input.wait_seconds > 5 {
                return Err("最多等待 5 秒。".into());
            }
            let mut run = check_run(&state, &input.run_id, handle)?;
            let deadline = std::time::Instant::now() + Duration::from_secs(input.wait_seconds);
            while run.status == "running" && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
                run = check_run(&state, &input.run_id, handle)?;
            }
            let files = experiments::artifacts(&state, &input.run_id)?;
            let metrics = if files
                .iter()
                .any(|f| f.path == "metrics.json" && f.kind == "file")
            {
                match experiments::read_artifact(&state, &input.run_id, "metrics.json".into()) {
                    Ok(file) => json!({"content":tail(file.content,32000)}),
                    Err(error) => json!({"error":error}),
                }
            } else {
                Value::Null
            };
            Ok(
                json!({"run":run,"log":tail(experiments::read_log(&state,&input.run_id)?,32000),"artifacts":files.into_iter().take(100).collect::<Vec<_>>(),"metrics":metrics}),
            )
        }
        "capsio_read_result" => {
            let input: ResultArgs = serde_json::from_value(args).map_err(|e| e.to_string())?;
            check_run(&state, &input.run_id, handle)?;
            let file = experiments::read_artifact(&state, &input.run_id, input.path)?;
            Ok(json!({"path":file.path,"content":tail(file.content,64000)}))
        }
        "capsio_stop_run" => {
            let input: RunArgs = serde_json::from_value(args).map_err(|e| e.to_string())?;
            check_run(&state, &input.run_id, handle)?;
            state.stop(&input.run_id)?;
            Ok(json!({"runId":input.run_id,"stopRequested":true}))
        }
        _ => Err("未知的 Capsio 实验工具。".into()),
    }
}

pub fn dispatch(
    app: tauri::AppHandle,
    project: String,
    domain: String,
    conversation: String,
    mut event: Value,
) {
    // Conversations started before the rename registered their tools as scientify_*.
    if let Some(rest) = event["params"]["tool"]
        .as_str()
        .and_then(|tool| tool.strip_prefix("scientify_"))
    {
        event["params"]["tool"] = json!(format!("capsio_{rest}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _ = with_entry(&app, &project, &domain, &conversation, |entry| {
            entry.adopt_turn(
                event["params"]["threadId"].as_str().unwrap_or_default(),
                event["params"]["turnId"].as_str().unwrap_or_default(),
            );
            Ok(())
        });
        if event["params"]["tool"] == "capsio_git_action"
            || notes::writes(&event["params"]["tool"])
            || docs::writes(&event["params"]["tool"])
        {
            let note = notes::writes(&event["params"]["tool"]);
            let doc = docs::writes(&event["params"]["tool"]);
            let queued = if doc {
                docs::queue(&app, &project, &domain, &conversation, &event)
            } else if note {
                notes::queue(&app, &project, &domain, &conversation, &event)
            } else {
                queue_git(&app, &project, &domain, &conversation, &event)
            };
            match queued {
                Ok(automatic) => {
                    if let Some(pending) = automatic {
                        let result = if doc {
                            docs::complete(
                                &app,
                                &project,
                                &domain,
                                &conversation,
                                pending,
                                &json!({"decision":"accept"}),
                            )
                        } else if note {
                            notes::complete(
                                &app,
                                &project,
                                &domain,
                                &conversation,
                                pending,
                                &json!({"decision":"accept"}),
                            )
                        } else {
                            complete_git(
                                &app,
                                &project,
                                &domain,
                                &conversation,
                                pending,
                                &json!({"decision":"accept"}),
                            )
                        };
                        if let Err(error) = result {
                            let _ = with_entry(&app, &project, &domain, &conversation, |entry| {
                                entry.session.respond(&event["id"], json!({"success":false,"contentItems":[{"type":"inputText","text":error}]}))
                            });
                        }
                    }
                    let _ = app.emit(
                        "agent-event",
                        json!({"projectId":project,"conversationId":conversation}),
                    );
                    return;
                }
                Err(error) => {
                    let _ = with_entry(&app, &project, &domain, &conversation, |entry| {
                        entry.session.respond(&event["id"], json!({"success":false,"contentItems":[{"type":"inputText","text":json!({"error":error}).to_string()}]}))
                    });
                    return;
                }
            }
        }
        let params = &event["params"];
        let handle = with_entry(&app, &project, &domain, &conversation, |entry| {
            entry.validate(params["threadId"].as_str().ok_or("工具线程缺失。")?)?;
            if entry.active_turn.as_deref() != params["turnId"].as_str() {
                return Err("工具任务已经结束。".into());
            }
            Ok((
                entry.handle.clone(),
                entry.owner.clone(),
                entry.browser_tools,
                entry.permission,
            ))
        });
        // Release the conversation lock while starting a run or waiting for output.
        let result = handle.and_then(|(handle, owner, browser_tools, permission)| {
            let tool = params["tool"].as_str().ok_or("工具名称缺失。")?;
            // A run writes to the project, which a read-only conversation must not do.
            if tool == "capsio_start_run" && permission == PermissionMode::ReadOnly {
                return Err("只读模式下不能启动正式运行，请把权限调到“询问”或以上。".into());
            }
            if super::super::web::handles(tool) {
                super::super::web::operate(tool, &params["arguments"])
            } else if tool.starts_with("capsio_browser_") {
                if !browser_tools {
                    return Err("此历史会话未注册浏览器工具，请新建会话。".into());
                }
                crate::browser::agent_operation(
                    &app,
                    &owner,
                    &project,
                    tool,
                    params["arguments"].clone(),
                    || {
                        with_entry(&app, &project, &domain, &conversation, |entry| {
                            Ok(entry.active_turn.as_deref() != params["turnId"].as_str())
                        })
                        .unwrap_or(true)
                    },
                )
            } else if tool.starts_with("capsio_")
                && matches!(
                    tool,
                    "capsio_list_papers" | "capsio_read_paper" | "capsio_search_paper"
                )
            {
                if !handle.paper_tools {
                    return Err("此历史会话未启用论文工具，请在同目录新建会话。".into());
                }
                papers::operate(&app, &owner, &handle, params, || {
                    with_entry(&app, &project, &domain, &conversation, |entry| {
                        Ok(entry.active_turn.as_deref() != params["turnId"].as_str())
                    })
                    .unwrap_or(true)
                })
            } else {
                match tool {
                    tool if docs::handles(tool) => {
                        docs::operate(&app, &project, tool, &params["arguments"])
                    }
                    "capsio_list_notes" | "capsio_read_note" => notes::operate(
                        &app.state::<AppState>().storage,
                        &project,
                        tool,
                        &params["arguments"],
                    ),
                    _ => execute(&app, &handle, permission, params),
                }
            }
        });
        let (success, text) = match result {
            Ok(value) => (true, value.to_string()),
            Err(error) => (false, json!({"error":error}).to_string()),
        };
        let _ = with_entry(&app, &project, &domain, &conversation, |entry| {
            entry.validate(params["threadId"].as_str().unwrap_or_default())?;
            if entry.active_turn.as_deref() != params["turnId"].as_str() {
                return Err("工具任务已经结束。".into());
            }
            entry.session.respond(
                &event["id"],
                json!({"success":success,"contentItems":[{"type":"inputText","text":text}]}),
            )
        });
    });
}

pub(super) fn queue_git<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    project: &str,
    domain: &str,
    conversation: &str,
    event: &Value,
) -> Result<Option<Value>, String> {
    if domain != "code" {
        return Err("Git 工具仅适用于代码工作区。".into());
    }
    let params = &event["params"];
    let mut request: crate::git::Action =
        serde_json::from_value(params["arguments"].clone()).map_err(|e| e.to_string())?;
    with_entry(app, project, domain, conversation, |entry| {
        entry.validate(params["threadId"].as_str().ok_or("工具线程缺失。")?)?;
        if entry.active_turn.as_deref() != params["turnId"].as_str() || entry.lease.is_none() {
            return Err("工具任务已经结束。".into());
        }
        let root = Path::new(&entry.handle.cwd);
        if request.kind == "restore" {
            request.expected_diff = Some(crate::git::diff(
                root,
                request.path.as_deref().ok_or("缺少文件路径。")?,
                false,
                None,
            )?);
        }
        if matches!(request.kind.as_str(), "stash-apply" | "stash-pop") {
            request.expected_sha = Some(
                crate::git::inspect(root)?
                    .stashes
                    .into_iter()
                    .find(|stash| Some(stash.id.as_str()) == request.name.as_deref())
                    .ok_or("Stash 不存在，请先刷新。")?
                    .sha,
            );
        }
        let id = json!(format!("capsio-git:{}", uuid::Uuid::new_v4()));
        let mut stored = event.clone();
        stored["params"]["arguments"] =
            serde_json::to_value(&request).map_err(|e| e.to_string())?;
        if entry.permission == PermissionMode::ReadOnly {
            return Err("只读模式下不能修改，请把权限调到“询问”或以上。".into());
        }
        if entry.permission == PermissionMode::Full {
            return Ok(Some(stored));
        }
        let mut visible = stored["params"]["arguments"].clone();
        if let Some(object) = visible.as_object_mut() {
            object.remove("expectedDiff");
            object.remove("expectedSha");
            object.retain(|_, value| !value.is_null());
        }
        let approval = json!({"kind":"request","method":"capsio/git/requestApproval","id":id,"params":{"threadId":entry.handle.thread_id,"turnId":entry.active_turn,"cwd":entry.handle.cwd,"request":visible,"command":serde_json::to_string_pretty(&visible).map_err(|e|e.to_string())?,"reason":request.expected_diff.as_ref().map(|diff|tail(diff.clone(),12000)).unwrap_or_default()}});
        entry.host_requests.insert(id.to_string(), stored);
        entry.requests.insert(id.to_string(), approval.clone());
        entry.host_events.push(approval);
        Ok(None)
    })
}

pub fn complete_git<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    project: &str,
    domain: &str,
    conversation: &str,
    event: Value,
    decision: &Value,
) -> Result<(), String> {
    let params = &event["params"];
    let handle = with_entry(app, project, domain, conversation, |entry| {
        entry.validate(params["threadId"].as_str().ok_or("工具线程缺失。")?)?;
        if entry.active_turn.as_deref() != params["turnId"].as_str() || entry.lease.is_none() {
            return Err("工具任务已经结束。".into());
        }
        Ok(entry.handle.clone())
    })?;
    let result = if decision["decision"] == "accept" {
        let storage = app.state::<AppState>();
        crate::git::resolve(&storage.storage, &storage.files, project, Some(&handle.cwd)).and_then(
            |root| {
                let action = serde_json::from_value(params["arguments"].clone())
                    .map_err(|e| e.to_string())?;
                crate::git::project_action(&storage.storage, &root, &action, true)
            },
        )
    } else {
        Err("用户拒绝了本次 Git 操作。".into())
    };
    let (success, text) = match result {
        Ok(output) => (true, json!({"output":output}).to_string()),
        Err(error) => (false, json!({"error":error}).to_string()),
    };
    with_entry(app, project, domain, conversation, |entry| {
        if entry.active_turn.as_deref() != params["turnId"].as_str() {
            return Err("工具任务已经结束。".into());
        }
        entry.session.respond(
            &event["id"],
            json!({"success":success,"contentItems":[{"type":"inputText","text":text}]}),
        )?;
        if decision["decision"] == "cancel" {
            entry.session.call(
                "turn/interrupt",
                json!({"threadId":handle.thread_id,"turnId":entry.active_turn}),
                HANDSHAKE_BUDGET,
            )?;
        }
        Ok(())
    })?;
    let _ = app.emit(
        "code-git-event",
        json!({"projectId":project,"workspaceRoot":handle.cwd}),
    );
    Ok(())
}
