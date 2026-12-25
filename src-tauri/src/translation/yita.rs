//! Yita owns capture and presentation; Capsio owns model access and application lifetime.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    Emitter, Manager,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    task::JoinSet,
};

type Replies = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;
struct Connection {
    sender: mpsc::UnboundedSender<Value>,
    replies: Replies,
}
#[derive(Default)]
pub struct YitaState {
    connection: Mutex<Option<Connection>>,
    starting: tokio::sync::Mutex<()>,
}

const SELECTION_STATE_FILE: &str = "capsio-selection-state.json";

fn translation_data_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app
        .state::<crate::AppState>()
        .storage
        .directory()
        .parent()
        .ok_or("数据目录无效")?
        .join("translation"))
}

fn read_selection_enabled_at(dir: &Path) -> bool {
    std::fs::read(dir.join(SELECTION_STATE_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value["enabled"].as_bool())
        .unwrap_or(false)
}

fn write_selection_enabled_at(dir: &Path, enabled: bool) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("无法准备翻译配置目录：{e}"))?;
    let target = dir.join(SELECTION_STATE_FILE);
    let temp = dir.join(format!("{SELECTION_STATE_FILE}.tmp"));
    let payload = serde_json::to_vec(&json!({ "enabled": enabled })).map_err(|e| e.to_string())?;
    std::fs::write(&temp, payload).map_err(|e| format!("保存划词状态失败：{e}"))?;
    std::fs::rename(&temp, &target).map_err(|e| format!("更新划词状态失败：{e}"))?;
    Ok(())
}

/// System-wide selection translation is opt-in (off by default) so Capsio does not install
/// global mouse/clipboard hooks until the user explicitly enables it.
pub fn is_selection_enabled<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    translation_data_dir(app)
        .map(|dir| read_selection_enabled_at(&dir))
        .unwrap_or(false)
}

fn is_running<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    app.try_state::<YitaState>().is_some_and(|state| {
        state.connection.lock().ok().is_some_and(|connection| {
            connection
                .as_ref()
                .is_some_and(|active| !active.sender.is_closed())
        })
    })
}

pub fn is_installed<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    executable(app).is_ok()
}

fn disabled_status(installed: bool) -> Value {
    json!({
        "enabled": false,
        "running": false,
        "hotkeyRunning": false,
        "installed": installed,
        "settingsError": Value::Null,
    })
}

fn executable<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    let id = crate::platform::runtimes::RuntimeId::Yita;
    let bundled = crate::platform::runtimes::bundled_dir_for(app, id);
    let development = crate::platform::runtimes::dev_dir_for(id);
    if let Some(dir) =
        crate::platform::runtimes::resolve_dir(id, bundled.as_deref(), Some(development.as_path()))
    {
        if let Some(candidate) = crate::platform::runtimes::quick_translate_executable(&dir) {
            return Ok(candidate);
        }
    }
    Err("翻译组件未安装，请在「设置 → 关于 Capsio」中同步组件，或运行 pnpm prepare:translation 后重新构建。".into())
}

/// The component as it can be started: on macOS a download-quarantined one runs from an
/// unmarked copy, as the full-text engine does (see `translator::runnable`).
fn launchable<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    executable: PathBuf,
) -> Result<PathBuf, String> {
    let (Some(dir), Some(name)) = (executable.parent(), executable.file_name()) else {
        return Ok(executable);
    };
    let modified = std::fs::metadata(&executable)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_secs());
    let stamp = format!(
        "{:x}",
        Sha256::digest(format!("{}-{modified}", app.package_info().version).as_bytes())
    );
    let copies = app
        .state::<crate::platform::data_location::DataLocation>()
        .container
        .join("quick-translate");
    let dir = crate::translation::translator::runnable(dir, Path::new(name), &stamp, &copies)?;
    Ok(dir.join(name))
}

fn model_identity(model: &Value) -> String {
    format!(
        "capsio-{:x}",
        Sha256::digest(
            json!([model["provider"], model["endpoint"], model["model"]])
                .to_string()
                .as_bytes()
        )
    )
}

fn configuration<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<Value, String> {
    let state = app.state::<crate::AppState>();
    let data = state.storage.load()?.unwrap_or_default();
    // Include provider/endpoint in Yita's in-memory cache identity, without transferring any secret.
    let model = model_identity(
        &crate::ai::translation_connection(&state, &data)
            .unwrap_or_else(|_| data["settings"]["model"].clone()),
    );
    Ok(
        json!({"type":"configure", "model":model, "legacy":data["settings"]["translation"].as_object().cloned().unwrap_or_default(), "language":"zh-CN"}),
    )
}

async fn ensure_started<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let state = app.state::<YitaState>();
    let _starting = state.starting.lock().await;
    if state
        .connection
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .is_some_and(|c| !c.sender.is_closed())
    {
        return Ok(());
    }
    let directory = translation_data_dir(app)?;
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let mut command = tokio::process::Command::new(launchable(app, executable(app)?)?);
    command
        .env(
            "CAPSIO_TRANSLATION_DATA",
            crate::platform::local_process::process_path(&directory),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|e| format!("翻译组件启动失败：{e}"))?;
    let mut input = child.stdin.take().ok_or("翻译输入管道不可用")?;
    let output = child.stdout.take().ok_or("翻译输出管道不可用")?;
    let (sender, mut outgoing) = mpsc::unbounded_channel::<Value>();
    let replies: Replies = Arc::default();
    let pending = replies.clone();
    let host = app.clone();
    let responses = sender.clone();
    *state.connection.lock().map_err(|e| e.to_string())? = Some(Connection { sender, replies });
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(output).lines();
        let mut tasks = JoinSet::new();
        let mut cancellations = HashMap::new();
        let result: Result<(), String> = async {
            loop {
                tokio::select! {
                    message = outgoing.recv() => {
                        let Some(message) = message else { break; };
                        if message["type"] == "shutdown" { break; }
                        let mut bytes = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
                        bytes.push(b'\n');
                        input.write_all(&bytes).await.map_err(|e| e.to_string())?;
                    }
                    line = lines.next_line() => {
                        let Some(line) = line.map_err(|e| e.to_string())? else { return Err("翻译组件已退出。".into()); };
                        if line.len() > 2 * 1024 * 1024 { return Err("翻译组件消息过大。".into()); }
                        let message: Value = serde_json::from_str(&line).map_err(|_| "翻译组件协议错误。")?;
                        let id = message["id"].as_str().ok_or("翻译组件消息缺少标识。")?.to_owned();
                        match message["type"].as_str() {
                            Some("conversation") => {
                                if tasks.len() >= 32 {
                                    let _ = responses.send(json!({"type":"conversationResult", "id":id, "error":"并行请求过多，请稍后重试。"}));
                                    continue;
                                }
                                let request = serde_json::from_value::<crate::translation::translation_window::ConversationRequest>(message["request"].clone());
                                let app = host.clone();
                                let output = responses.clone();
                                tasks.spawn(async move {
                                    let result = match request {
                                        Ok(request) => crate::translation::translation_window::conversation(&app, request).await,
                                        Err(error) => Err(format!("翻译问答协议错误：{error}")),
                                    };
                                    let reply = match result {
                                        Ok(result) => json!({"type":"conversationResult","id":id,"result":result}),
                                        Err(error) => json!({"type":"conversationResult","id":id,"error":error}),
                                    };
                                    let _ = output.send(reply);
                                    id
                                });
                            }
                            Some("reply") => {
                                crate::platform::tray::update(&host, &message["result"]);
                                if let Some(reply) = pending.lock().map_err(|e| e.to_string())?.remove(&id) {
                                    let result = if let Some(error) = message["error"].as_str() { Err(error.to_string()) } else { Ok(message["result"].clone()) };
                                    let _ = reply.send(result);
                                }
                            }
                            Some("status") => { crate::platform::tray::update(&host, &message["result"]); }
                            Some("completion") => {
                                if cancellations.contains_key(&id) { return Err("翻译请求标识重复。".into()); }
                                if cancellations.len() >= 16 {
                                    let _ = responses.send(json!({"type":"error", "id":id, "error":"并行翻译请求过多。"}));
                                    continue;
                                }
                                let app = host.clone();
                                let body = message["body"].clone();
                                let output = responses.clone();
                                let request_id = id.clone();
                                let handle = tasks.spawn(async move {
                                    let result = translate(&app, &body, &request_id, &output).await;
                                    let message = match result { Ok(()) => json!({"type":"complete", "id":request_id}), Err(error) => json!({"type":"error", "id":request_id, "error":error.message, "status":error.status}) };
                                    let _ = output.send(message);
                                    request_id
                                });
                                cancellations.insert(id, handle);
                            }
                            Some("cancel") => { if let Some(handle) = cancellations.remove(&id) { handle.abort(); } }
                            _ => return Err("翻译组件返回未知消息。".into()),
                        }
                    }
                    completed = tasks.join_next(), if !tasks.is_empty() => {
                        if let Some(Ok(id)) = completed { cancellations.remove(&id); }
                    }
                }
            }
            Ok(())
        }.await;
        tasks.abort_all();
        drop(input); // EOF also shuts down Yita's hooks and its native helper on parent exit.
        outgoing.close();
        if tokio::time::timeout(Duration::from_secs(3), child.wait())
            .await
            .is_err()
        {
            let _ = child.kill().await;
        }
        let error = result.err().unwrap_or_else(|| "翻译组件已关闭。".into());
        if let Ok(mut pending) = pending.lock() {
            for (_, reply) in pending.drain() {
                let _ = reply.send(Err(error.clone()));
            }
        }
        let _ = host.emit("translation-service-stopped", error);
    });
    send(app, configuration(app)?).await?;
    Ok(())
}

/// Translates with the saved model. A refused official-model token (it is
/// replaced each launch and on another sign-in) is renewed once.
async fn translate<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    body: &Value,
    id: &str,
    output: &mpsc::UnboundedSender<Value>,
) -> Result<(), crate::ai::stream::StreamError> {
    let (request, official) = model_request(app, body, None).await?;
    match complete(request, id, output).await {
        Err(error) if error.status == 401 && official.is_some() => {
            let (request, _) = model_request(app, body, official.as_deref()).await?;
            complete(request, id, output).await
        }
        Err(error) if official.is_some() => Err(official_problem(error)),
        result => result,
    }
}

/// What the official service's refusals mean, instead of a bare HTTP status.
fn official_problem(error: crate::ai::stream::StreamError) -> crate::ai::stream::StreamError {
    let message = match error.status {
        401 => "官方模型令牌已失效，请重新登录后再试。",
        402 => "官方模型额度已用完，可以在“设置 → 账号与订阅”查看。",
        403 => "当前套餐不能使用这个模型，或账号已停用。",
        404 => "当前翻译模型不存在或已下架，请在“设置 → 翻译”更换翻译模型。",
        429 => "官方模型今天的用量已到上限，或请求太频繁，请稍后再试。",
        _ => return error,
    };
    crate::ai::stream::StreamError {
        message: message.into(),
        status: error.status,
    }
}

/// The request for the saved model, and the official-model token it carries
/// when the model is Capsio's own. `stale` is a token the server refused.
async fn model_request<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    body: &Value,
    stale: Option<&str>,
) -> Result<(crate::ai::AIRequest, Option<String>), String> {
    let state = app.state::<crate::AppState>();
    let data = state.storage.load()?.ok_or("请先配置 AI 模型。")?;
    let model = &crate::ai::translation_connection(&state, &data)?;
    if body["model"] != model_identity(model) {
        return Err("模型配置已更新，请重新翻译。".into());
    }
    let provider = model["provider"].as_str().unwrap_or("ollama");
    // The official models take this device's model token, which is kept in
    // memory only and never in the credential store.
    let official = if model["serviceId"] == "capsio" {
        Some(crate::collaboration::model_token(&state, stale.is_some(), stale).await?)
    } else {
        None
    };
    let endpoint = if official.is_some() {
        crate::collaboration::device(&state)
            .ok()
            .map(|device| device.endpoint)
            .filter(|value| !value.trim().is_empty())
            .or_else(|| model["endpoint"].as_str().map(str::to_owned))
            .ok_or("请先配置 AI 服务地址。")?
    } else {
        model["endpoint"]
            .as_str()
            .ok_or("请先配置 AI 服务地址。")?
            .to_owned()
    };
    let key = match &official {
        Some(token) => Some(token.clone()),
        None => crate::platform::credentials::load_for_model(
            state.storage.directory(),
            provider,
            &endpoint,
        )?,
    };
    let request = serde_json::from_value(json!({
        "provider": provider,
        "endpoint": endpoint,
        "apiKey": key,
        "model": model["model"],
        "messages": body["messages"],
        "max_tokens": body["max_tokens"],
        "temperature": body["temperature"],
        "disableThinking": true
    }))
    .map_err(|_| "翻译请求格式错误。")?;
    Ok((request, official))
}

async fn complete(
    request: crate::ai::AIRequest,
    id: &str,
    output: &mpsc::UnboundedSender<Value>,
) -> Result<(), crate::ai::stream::StreamError> {
    let request_id = id.to_owned();
    let sender = output.clone();
    let channel = Channel::new(move |response| {
        if let InvokeResponseBody::Json(raw) = response {
            let value: Value = serde_json::from_str(&raw)
                .map_err(|e| tauri::Error::Io(std::io::Error::other(e)))?;
            if value["type"] == "delta" {
                sender
                    .send(json!({"type":"delta","id":request_id,"text":value["text"]}))
                    .map_err(|_| {
                        tauri::Error::Io(std::io::Error::other("Translation pipe closed"))
                    })?;
            }
        }
        Ok(())
    });
    let mut text = String::new();
    crate::ai::stream::complete_stream(&request, &mut text, &channel).await?;
    if text.trim().is_empty() {
        return Err("模型未返回文本。".into());
    }
    Ok(())
}

async fn send<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    action: Value,
) -> Result<Value, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let (reply, received) = oneshot::channel();
    let pending = {
        let state = app.state::<YitaState>();
        let connection = state.connection.lock().map_err(|e| e.to_string())?;
        let connection = connection.as_ref().ok_or("翻译组件未启动。")?;
        connection
            .replies
            .lock()
            .map_err(|e| e.to_string())?
            .insert(id.clone(), reply);
        connection
            .sender
            .send(json!({"type":"command","id":id,"action":action}))
            .map_err(|_| "翻译组件已断开。")?;
        connection.replies.clone()
    };
    let result = tokio::time::timeout(Duration::from_secs(20), received).await;
    pending.lock().map_err(|e| e.to_string())?.remove(&id);
    result
        .map_err(|_| "翻译组件响应超时。")?
        .map_err(|_| "翻译组件已断开。")?
}

pub async fn command<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    action: Value,
) -> Result<Value, String> {
    match action["type"].as_str() {
        Some("status") if !is_running(app) && !is_selection_enabled(app) => {
            let status = disabled_status(is_installed(app));
            crate::platform::tray::update(app, &status);
            return Ok(status);
        }
        Some("appearance") if !is_running(app) => {
            return Ok(disabled_status(is_installed(app)));
        }
        Some("enabled") => {
            let want = action["enabled"].as_bool().ok_or("缺少划词开关状态。")?;
            if want && !is_installed(app) {
                return Err(
                    "全局划词组件尚未安装，请在「设置 → 翻译」中点击按需下载并启用。".into(),
                );
            }
            let dir = translation_data_dir(app)?;
            write_selection_enabled_at(&dir, want)?;
            if !want {
                if is_running(app) {
                    let _ = send(app, action).await;
                    stop(app);
                }
                let status = disabled_status(is_installed(app));
                crate::platform::tray::update(app, &status);
                return Ok(status);
            }
            ensure_started(app).await?;
            let mut reply = send(app, action).await?;
            if let Some(obj) = reply.as_object_mut() {
                obj.insert("installed".into(), Value::Bool(true));
            }
            return Ok(reply);
        }
        _ => {}
    }
    ensure_started(app).await?;
    let mut reply = send(app, action).await?;
    if let Some(obj) = reply.as_object_mut() {
        obj.insert("installed".into(), Value::Bool(true));
    }
    Ok(reply)
}

pub fn stop<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Ok(mut connection) = app.state::<YitaState>().connection.lock() {
        if let Some(connection) = connection.take() {
            let _ = connection.sender.send(json!({"type":"shutdown"}));
        }
    }
}

pub fn refresh<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    // Storage-only test hosts do not install the desktop translation component.
    if app.try_state::<YitaState>().is_none() {
        return;
    }
    if !is_running(app) && !is_selection_enabled(app) {
        return;
    }
    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = async { command(&host, configuration(&host)?).await }.await;
        if let Err(error) = result {
            let _ = host.emit("translation-service-stopped", error);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn hosted_requests_use_saved_model_and_stream_only_their_own_deltas() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let temp = tempfile::tempdir().unwrap();
        let storage =
            Arc::new(capsio_core::storage::Storage::open(temp.path().join("data")).unwrap());
        let mut data = capsio_core::workspace::empty();
        data["revision"] = json!(1);
        data["settings"]["model"] =
            json!({"provider":"openai","endpoint":endpoint,"model":"saved-model"});
        storage.save(data.clone(), 0).unwrap();
        let app = tauri::test::mock_builder()
            .manage(crate::AppState {
                files: Arc::new(capsio_core::research::ResearchFiles::new(
                    storage.directory().into(),
                )),
                storage,
                legacy: temp.path().join("legacy"),
            })
            .build(crate::app_context())
            .unwrap();
        let model = configuration(app.handle()).unwrap()["model"].clone();
        assert!(!model.as_str().unwrap().contains(&endpoint));
        let (request, official) = tauri::async_runtime::block_on(model_request(app.handle(), &json!({
            "model":model, "endpoint":"https://untrusted.invalid", "apiKey":"ignored-child-input",
            "messages":[{"role":"user","content":"fixture"}], "max_tokens":768,"temperature":0.4,
        }), None)).unwrap();
        assert!(official.is_none());
        assert!(tauri::async_runtime::block_on(model_request(
            app.handle(),
            &json!({"model":"stale-model"}),
            None
        ))
        .is_err());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let length = socket.read(&mut chunk).unwrap();
                assert_ne!(length, 0);
                bytes.extend_from_slice(&chunk[..length]);
                let raw = String::from_utf8_lossy(&bytes);
                if let Some((headers, body)) = raw.split_once("\r\n\r\n") {
                    let size: usize = headers
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length: ")
                                .and_then(|v| v.parse().ok())
                        })
                        .unwrap();
                    if body.len() >= size {
                        let body: Value = serde_json::from_str(&body[..size]).unwrap();
                        assert_eq!(body["model"], "saved-model");
                        assert_eq!(body["max_tokens"], 768);
                        assert_eq!(body["temperature"], 0.4);
                        assert!(!raw.contains("ignored-child-input"));
                        break;
                    }
                }
            }
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"fixture translation\"}}]}\n\ndata: [DONE]\n\n";
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        });
        let (sender, mut receiver) = mpsc::unbounded_channel();
        tauri::async_runtime::block_on(complete(request, "translation-only", &sender)).unwrap();
        let delta = receiver.try_recv().unwrap();
        assert_eq!(delta["id"], "translation-only");
        assert_eq!(delta["text"], "fixture translation");
        server.join().unwrap();
    }

    #[test]
    fn the_official_model_takes_this_devices_model_token_not_a_stored_key() {
        let temp = tempfile::tempdir().unwrap();
        let storage =
            Arc::new(capsio_core::storage::Storage::open(temp.path().join("data")).unwrap());
        let mut data = capsio_core::workspace::empty();
        data["revision"] = json!(1);
        data["settings"]["model"] = json!({
            "provider":"openai","serviceId":"capsio","endpoint":"https://127.0.0.1:9","model":"official"
        });
        storage.save(data, 0).unwrap();
        let app = tauri::test::mock_builder()
            .manage(crate::AppState {
                files: Arc::new(capsio_core::research::ResearchFiles::new(
                    storage.directory().into(),
                )),
                storage,
                legacy: temp.path().join("legacy"),
            })
            .build(crate::app_context())
            .unwrap();
        let model = configuration(app.handle()).unwrap()["model"].clone();
        // Signed out there is no token, so nothing is sent without one.
        let error = tauri::async_runtime::block_on(model_request(
            app.handle(),
            &json!({"model":model,"messages":[]}),
            None,
        ))
        .err()
        .unwrap();
        assert!(error.contains("登录"), "{error}");
    }

    #[test]
    fn independent_translation_model_overrides_default_model_when_configured() {
        let temp = tempfile::tempdir().unwrap();
        let storage =
            Arc::new(capsio_core::storage::Storage::open(temp.path().join("data")).unwrap());
        let mut data = capsio_core::workspace::empty();
        data["revision"] = json!(1);
        data["settings"]["model"] =
            json!({"provider":"openai","endpoint":"http://127.0.0.1:9001","model":"chat-model"});
        data["settings"]["translationModel"] = json!({"provider":"openai","endpoint":"http://127.0.0.1:9002","model":"translate-model"});
        storage.save(data, 0).unwrap();
        let app = tauri::test::mock_builder()
            .manage(crate::AppState {
                files: Arc::new(capsio_core::research::ResearchFiles::new(
                    storage.directory().into(),
                )),
                storage,
                legacy: temp.path().join("legacy"),
            })
            .build(crate::app_context())
            .unwrap();
        let configured_id = configuration(app.handle()).unwrap()["model"].clone();
        let expected_id = model_identity(&json!({
            "provider": "openai",
            "endpoint": "http://127.0.0.1:9002",
            "model": "translate-model"
        }));
        assert_eq!(configured_id, expected_id);
        let default_id = model_identity(&json!({
            "provider": "openai",
            "endpoint": "http://127.0.0.1:9001",
            "model": "chat-model"
        }));
        assert!(tauri::async_runtime::block_on(model_request(
            app.handle(),
            &json!({"model": default_id, "messages": [{"role": "user", "content": "hi"}]}),
            None,
        ))
        .is_err());
        let (_request, official) = tauri::async_runtime::block_on(model_request(
            app.handle(),
            &json!({"model": configured_id, "messages": [{"role": "user", "content": "hi"}]}),
            None,
        ))
        .unwrap();
        assert!(official.is_none());
    }

    #[test]
    fn quick_translation_suppresses_thinking_and_falls_back_on_400() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let temp = tempfile::tempdir().unwrap();
        let storage =
            Arc::new(capsio_core::storage::Storage::open(temp.path().join("data")).unwrap());
        let mut data = capsio_core::workspace::empty();
        data["revision"] = json!(1);
        data["settings"]["model"] =
            json!({"provider":"openai","endpoint":endpoint,"model":"deepseek-flash"});
        storage.save(data, 0).unwrap();
        let app = tauri::test::mock_builder()
            .manage(crate::AppState {
                files: Arc::new(capsio_core::research::ResearchFiles::new(
                    storage.directory().into(),
                )),
                storage,
                legacy: temp.path().join("legacy"),
            })
            .build(crate::app_context())
            .unwrap();
        let model = configuration(app.handle()).unwrap()["model"].clone();
        let (request, _) = tauri::async_runtime::block_on(model_request(
            app.handle(),
            &json!({"model": model, "messages": [{"role": "user", "content": "hello"}]}),
            None,
        ))
        .unwrap();
        assert!(request.disable_thinking);
        let server = std::thread::spawn(move || {
            let mut seen_bodies = Vec::new();
            for attempt in 0..2 {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let length = socket.read(&mut chunk).unwrap();
                    assert_ne!(length, 0);
                    bytes.extend_from_slice(&chunk[..length]);
                    let raw = String::from_utf8_lossy(&bytes);
                    if let Some((headers, body)) = raw.split_once("\r\n\r\n") {
                        let size: usize = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length: ")
                                    .and_then(|v| v.parse().ok())
                            })
                            .unwrap();
                        if body.len() >= size {
                            seen_bodies.push(serde_json::from_str::<Value>(&body[..size]).unwrap());
                            break;
                        }
                    }
                }
                if attempt == 0 {
                    let err = "{\"error\":\"unsupported field\"}";
                    write!(
                        socket,
                        "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{err}",
                        err.len()
                    )
                    .unwrap();
                } else {
                    let body = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\ndata: [DONE]\n\n";
                    write!(
                        socket,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                }
            }
            seen_bodies
        });
        let (sender, mut receiver) = mpsc::unbounded_channel();
        tauri::async_runtime::block_on(complete(request, "thinking-test", &sender)).unwrap();
        let delta = receiver.try_recv().unwrap();
        assert_eq!(delta["text"], "你好");
        let seen = server.join().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["thinking"]["type"], "disabled");
        assert!(seen[1].get("thinking").is_none());
    }

    #[test]
    fn selection_translation_defaults_to_off_and_persists_explicit_toggle() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("translation");
        assert!(!read_selection_enabled_at(&dir));
        write_selection_enabled_at(&dir, true).unwrap();
        assert!(read_selection_enabled_at(&dir));
        write_selection_enabled_at(&dir, false).unwrap();
        assert!(!read_selection_enabled_at(&dir));
    }
}

#[tauri::command]
pub async fn translation_service<R: tauri::Runtime>(
    view: tauri::Webview<R>,
    app: tauri::AppHandle<R>,
    action: Value,
) -> Result<Value, String> {
    crate::ipc::trusted(&view)?;
    if !matches!(
        action["type"].as_str(),
        Some("status" | "settings" | "enabled" | "translate" | "clipboard" | "appearance")
    ) {
        return Err("未知翻译操作。".into());
    }
    command(&app, action).await
}
