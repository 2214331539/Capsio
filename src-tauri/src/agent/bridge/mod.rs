//! Per-session loopback HTTP bridge translating OpenAI Responses API calls from the bundled
//! Codex Agent engine into native Anthropic Messages and Google Gemini API requests.
//!
//! Security & lifecycle:
//! - Binds strictly to `127.0.0.1:0` (ephemeral port, never exposed externally).
//! - Requires a random 64-hex ephemeral bearer token on every request.
//! - Runs only while its owning `SessionEntry` or verification probe is alive; `Drop`
//!   terminates the listener immediately via a `oneshot` shutdown signal.

pub(crate) mod translate;

use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
pub(crate) use translate::BridgeProvider;
use translate::{responses_to_anthropic, responses_to_gemini, ResponsesEmitter};
use uuid::Uuid;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 24 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct UpstreamConfig {
    pub(crate) provider: BridgeProvider,
    pub(crate) endpoint: reqwest::Url,
    pub(crate) api_key: Option<String>,
}

/// Live loopback bridge; dropping it shuts down the listener immediately.
pub(crate) struct BridgeHandle {
    base_url: String,
    token: String,
    shutdown: Option<oneshot::Sender<()>>,
}

impl BridgeHandle {
    pub(crate) fn start(upstream: UpstreamConfig) -> Result<Self, String> {
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("无法启动本地协议桥：{e}"))?;
        let port = std_listener
            .local_addr()
            .map_err(|e| format!("无法获取本地协议桥端口：{e}"))?
            .port();
        std_listener
            .set_nonblocking(true)
            .map_err(|e| format!("无法配置本地协议桥套接字：{e}"))?;

        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let (tx, mut rx) = oneshot::channel::<()>();
        let shared = Arc::new((upstream, token.clone()));

        let spawn_loop = move || async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                return;
            };
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break; };
                        let ctx = Arc::clone(&shared);
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, ctx).await;
                        });
                    }
                }
            }
        };

        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(spawn_loop());
        } else {
            tauri::async_runtime::spawn(spawn_loop());
        }

        Ok(Self {
            base_url: format!("http://127.0.0.1:{port}/v1"),
            token,
            shutdown: Some(tx),
        })
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }

    pub(crate) fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for BridgeHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

struct HttpRequest {
    method: String,
    path: String,
    auth: Option<String>,
    body: Vec<u8>,
}

async fn read_http_request(
    stream: &mut TcpStream,
) -> Result<HttpRequest, (&'static str, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err((
                "431 Request Header Fields Too Large",
                "Request headers too large",
            ));
        }
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|_| ("400 Bad Request", "Failed to read request"))?;
        if n == 0 {
            return Err(("400 Bad Request", "Empty request"));
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let head = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| ("400 Bad Request", "Invalid header encoding"))?;
    let mut lines = head.split("\r\n");
    let req_line = lines
        .next()
        .ok_or(("400 Bad Request", "Missing request line"))?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut auth: Option<String> = None;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let val = val.trim();
            if name == "content-length" {
                content_length = val.parse::<usize>().ok();
            } else if name == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if name == "authorization" {
                auth = Some(val.to_string());
            }
        }
    }

    let mut rest = buf[header_end + 4..].to_vec();
    let body = if is_chunked {
        decode_chunked_body(stream, &mut rest).await?
    } else {
        let wanted = content_length.unwrap_or(0);
        if wanted > MAX_BODY_BYTES {
            return Err(("413 Payload Too Large", "Request body too large"));
        }
        while rest.len() < wanted {
            let n = stream
                .read(&mut chunk)
                .await
                .map_err(|_| ("400 Bad Request", "Failed to read body"))?;
            if n == 0 {
                break;
            }
            rest.extend_from_slice(&chunk[..n]);
        }
        rest.truncate(wanted);
        rest
    };

    Ok(HttpRequest {
        method,
        path,
        auth,
        body,
    })
}

async fn decode_chunked_body(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
) -> Result<Vec<u8>, (&'static str, &'static str)> {
    let mut out = Vec::new();
    let mut scratch = [0u8; 4096];
    let mut cursor = 0usize;
    loop {
        let crlf = loop {
            if let Some(pos) = buf[cursor..].windows(2).position(|w| w == b"\r\n") {
                break cursor + pos;
            }
            let n = stream
                .read(&mut scratch)
                .await
                .map_err(|_| ("400 Bad Request", "Chunked read error"))?;
            if n == 0 {
                return Err(("400 Bad Request", "Unexpected EOF in chunked body"));
            }
            buf.extend_from_slice(&scratch[..n]);
        };
        let size_line = std::str::from_utf8(&buf[cursor..crlf])
            .map_err(|_| ("400 Bad Request", "Bad chunk size"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| ("400 Bad Request", "Invalid chunk size"))?;
        cursor = crlf + 2;
        if size == 0 {
            break;
        }
        if out.len() + size > MAX_BODY_BYTES {
            return Err(("413 Payload Too Large", "Chunked body too large"));
        }
        while buf.len() < cursor + size + 2 {
            let n = stream
                .read(&mut scratch)
                .await
                .map_err(|_| ("400 Bad Request", "Chunked payload read error"))?;
            if n == 0 {
                return Err(("400 Bad Request", "Unexpected EOF in chunk payload"));
            }
            buf.extend_from_slice(&scratch[..n]);
        }
        out.extend_from_slice(&buf[cursor..cursor + size]);
        cursor += size + 2;
    }
    Ok(out)
}

async fn write_json_error(stream: &mut TcpStream, status: &str, message: &str) {
    let body = json!({ "error": { "message": message } }).to_string();
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body.as_bytes()).await;
    let _ = stream.flush().await;
}

async fn write_chunk(stream: &mut TcpStream, payload: &str) -> std::io::Result<()> {
    if payload.is_empty() {
        return Ok(());
    }
    let header = format!("{:x}\r\n", payload.len());
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(payload.as_bytes()).await?;
    stream.write_all(b"\r\n").await?;
    stream.flush().await
}

fn redact_secret(text: &str, secret: Option<&str>) -> String {
    let redacted = match secret.filter(|s| !s.is_empty()) {
        Some(key) => text.replace(key, "[redacted]"),
        None => text.to_string(),
    };
    redacted
        .chars()
        .filter(|c| !c.is_control())
        .take(400)
        .collect()
}

fn build_upstream_client(url: &reqwest::Url) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(300))
        .redirect(reqwest::redirect::Policy::none());
    let is_local = url
        .host_str()
        .is_some_and(|h| matches!(h, "localhost" | "127.0.0.1" | "[::1]" | "::1"));
    builder = if is_local {
        builder.no_proxy()
    } else {
        crate::platform::network::client(builder)
    };
    builder.build().map_err(|e| e.to_string())
}

async fn handle_connection(
    mut stream: TcpStream,
    ctx: Arc<(UpstreamConfig, String)>,
) -> std::io::Result<()> {
    let req = match read_http_request(&mut stream).await {
        Ok(req) => req,
        Err((status, msg)) => {
            write_json_error(&mut stream, status, msg).await;
            return Ok(());
        }
    };
    let expected_auth = format!("Bearer {}", ctx.1);
    if req.auth.as_deref() != Some(expected_auth.as_str()) {
        write_json_error(&mut stream, "401 Unauthorized", "Invalid bridge token").await;
        return Ok(());
    }
    let path = req.path.split('?').next().unwrap_or("");
    if req.method != "POST" || !matches!(path, "/v1/responses" | "/responses") {
        write_json_error(&mut stream, "404 Not Found", "Unsupported bridge route").await;
        return Ok(());
    }
    let body: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(_) => {
            write_json_error(&mut stream, "400 Bad Request", "Invalid JSON body").await;
            return Ok(());
        }
    };

    let upstream = &ctx.0;
    let model = body["model"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    let http = match build_upstream_client(&upstream.endpoint) {
        Ok(c) => c,
        Err(e) => {
            write_json_error(&mut stream, "500 Internal Server Error", &e).await;
            return Ok(());
        }
    };

    let call = match upstream.provider {
        BridgeProvider::Anthropic => {
            let mut url = upstream.endpoint.clone();
            url.set_path(&format!("{}/messages", url.path().trim_end_matches('/')));
            let mut b = http
                .post(url)
                .header("anthropic-version", "2023-06-01")
                .json(&responses_to_anthropic(&body));
            if let Some(key) = upstream
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
            {
                b = b.header("x-api-key", key);
            }
            b
        }
        BridgeProvider::Gemini => {
            let mut url = upstream.endpoint.clone();
            url.set_path(&format!(
                "{}/models/{}:streamGenerateContent",
                url.path().trim_end_matches('/'),
                model
            ));
            let mut b = http
                .post(url)
                .query(&[("alt", "sse")])
                .json(&responses_to_gemini(&body));
            if let Some(key) = upstream
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
            {
                b = b.header("x-goog-api-key", key);
            }
            b
        }
    };

    let response = match call.send().await {
        Ok(r) => r,
        Err(err) => {
            write_json_error(
                &mut stream,
                "502 Bad Gateway",
                &redact_secret(
                    &format!("Upstream request failed: {err}"),
                    upstream.api_key.as_deref(),
                ),
            )
            .await;
            return Ok(());
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let status_line = format!(
            "{} {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or("Error")
        );
        let err_bytes = response.bytes().await.unwrap_or_default();
        let raw_msg = serde_json::from_slice::<Value>(&err_bytes)
            .ok()
            .and_then(|v| {
                v["error"]["message"]
                    .as_str()
                    .or_else(|| v["message"].as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| String::from_utf8_lossy(&err_bytes).into_owned());
        let safe = redact_secret(&raw_msg, upstream.api_key.as_deref());
        write_json_error(&mut stream, &status_line, &safe).await;
        return Ok(());
    }

    let sse_head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
    stream.write_all(sse_head.as_bytes()).await?;

    let mut emitter = ResponsesEmitter::new(model);
    write_chunk(&mut stream, &emitter.created_frame()).await?;

    let mut events = response.bytes_stream().eventsource();
    while let Some(event) = events.next().await {
        let Ok(ev) = event else {
            break;
        };
        let data = ev.data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        let frames = match upstream.provider {
            BridgeProvider::Anthropic => handle_anthropic_event(&mut emitter, &value),
            BridgeProvider::Gemini => handle_gemini_event(&mut emitter, &value),
        };
        for frame in frames {
            if write_chunk(&mut stream, &frame).await.is_err() {
                return Ok(());
            }
        }
    }

    for frame in emitter.finish() {
        if write_chunk(&mut stream, &frame).await.is_err() {
            return Ok(());
        }
    }
    let _ = stream.write_all(b"0\r\n\r\n").await;
    let _ = stream.flush().await;
    Ok(())
}

fn handle_anthropic_event(emitter: &mut ResponsesEmitter, value: &Value) -> Vec<String> {
    match value["type"].as_str() {
        Some("message_start") => {
            if let Some(tok) = value["message"]["usage"]["input_tokens"].as_u64() {
                emitter.input_tokens = emitter.input_tokens.max(tok);
            }
            Vec::new()
        }
        Some("content_block_start") => {
            let block = &value["content_block"];
            if block["type"].as_str() == Some("tool_use") {
                let call_id = block["id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("call_{}", Uuid::new_v4().simple()));
                let name = block["name"].as_str().unwrap_or_default().to_string();
                return emitter.start_tool(call_id, name);
            }
            Vec::new()
        }
        Some("content_block_delta") => {
            let delta = &value["delta"];
            match delta["type"].as_str() {
                Some("text_delta") => emitter.push_text_delta(delta["text"].as_str().unwrap_or("")),
                Some("input_json_delta") => {
                    emitter.push_tool_args_delta(delta["partial_json"].as_str().unwrap_or(""))
                }
                _ => Vec::new(),
            }
        }
        Some("content_block_stop") => {
            let mut frames = emitter.close_tool();
            frames.extend(emitter.close_message());
            frames
        }
        Some("message_delta") => {
            if let Some(tok) = value["usage"]["output_tokens"].as_u64() {
                emitter.output_tokens = emitter.output_tokens.max(tok);
            }
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn handle_gemini_event(emitter: &mut ResponsesEmitter, value: &Value) -> Vec<String> {
    if let Some(in_tok) = value["usageMetadata"]["promptTokenCount"].as_u64() {
        emitter.input_tokens = emitter.input_tokens.max(in_tok);
    }
    if let Some(out_tok) = value["usageMetadata"]["candidatesTokenCount"].as_u64() {
        emitter.output_tokens = emitter.output_tokens.max(out_tok);
    }
    let mut frames = Vec::new();
    for part in value["candidates"][0]["content"]["parts"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if part["thought"].as_bool() == Some(true) {
            continue;
        }
        if let Some(text) = part["text"].as_str() {
            frames.extend(emitter.push_text_delta(text));
        } else if let Some(fc) = part.get("functionCall").filter(|v| v.is_object()) {
            let name = fc["name"].as_str().unwrap_or_default().to_string();
            let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
            frames.extend(emitter.emit_complete_tool_call(name, &args));
        }
    }
    frames
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spawn_mock_upstream(
        expected_path: &'static str,
        sse_body: &'static str,
    ) -> (reqwest::Url, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 8192];
            let n = stream.read(&mut buf).unwrap();
            let raw = String::from_utf8_lossy(&buf[..n]).into_owned();
            assert!(
                raw.contains(expected_path),
                "expected {expected_path} in request: {raw}"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse_body}",
                sse_body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
            raw
        });
        (
            reqwest::Url::parse(&format!("http://127.0.0.1:{}/v1", addr.port())).unwrap(),
            handle,
        )
    }

    #[test]
    fn bridges_anthropic_tool_call_and_text_to_responses_sse() {
        let sse = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":12}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_01\",\"name\":\"read_file\",\"input\":{}}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"a.md\\\"}\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":8}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
        );
        let (endpoint, server) = spawn_mock_upstream("POST /v1/messages", sse);
        tauri::async_runtime::block_on(async move {
            let bridge = BridgeHandle::start(UpstreamConfig {
                provider: BridgeProvider::Anthropic,
                endpoint,
                api_key: Some("sk-ant-test".into()),
            })
            .unwrap();
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            // Wrong token must be rejected.
            let unauth = client
                .post(format!("{}/responses", bridge.base_url()))
                .bearer_auth("wrong-token")
                .json(&json!({"model":"claude-sonnet-4-5","input":"hi"}))
                .send()
                .await
                .unwrap();
            assert_eq!(unauth.status().as_u16(), 401);

            let resp = client
                .post(format!("{}/responses", bridge.base_url()))
                .bearer_auth(bridge.token())
                .json(&json!({
                    "model": "claude-sonnet-4-5",
                    "instructions": "Be concise",
                    "input": [{"role":"user","content":"Read a.md"}],
                    "tools": [{"type":"function","name":"read_file","description":"Read","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}],
                    "tool_choice": "auto",
                    "stream": true
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), 200);
            let text = resp.text().await.unwrap();
            assert!(text.contains("event: response.created"));
            assert!(text.contains("event: response.function_call_arguments.delta"));
            assert!(text.contains("event: response.completed"));
            assert!(text.contains("\"call_id\":\"toolu_01\""));
            assert!(text.contains("\"name\":\"read_file\""));
        });
        let raw_req = server.join().unwrap();
        assert!(raw_req.contains("x-api-key: sk-ant-test"));
        assert!(raw_req.contains("anthropic-version: 2023-06-01"));
    }

    #[test]
    fn bridges_gemini_function_call_and_text_to_responses_sse() {
        let sse = concat!(
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"functionCall\":{\"name\":\"lookup\",\"args\":{\"q\":\"capsio\"}}}]}}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":5}}\n\n",
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"Done.\"}]}}]}\n\n"
        );
        let (endpoint, server) = spawn_mock_upstream(
            "POST /v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
            sse,
        );
        tauri::async_runtime::block_on(async move {
            let bridge = BridgeHandle::start(UpstreamConfig {
                provider: BridgeProvider::Gemini,
                endpoint,
                api_key: Some("gm-test-key".into()),
            })
            .unwrap();
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let resp = client
                .post(format!("{}/responses", bridge.base_url()))
                .bearer_auth(bridge.token())
                .json(&json!({
                    "model": "gemini-2.5-flash",
                    "input": [{"role":"user","content":"Search"}],
                    "tools": [{"type":"function","name":"lookup","description":"Search","parameters":{"type":"object","properties":{"q":{"type":"string"}},"additionalProperties":false}}],
                    "tool_choice": "auto",
                    "stream": true
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), 200);
            let text = resp.text().await.unwrap();
            assert!(text.contains("event: response.completed"));
            assert!(text.contains("\"name\":\"lookup\""));
            assert!(text.contains("\"text\":\"Done.\""));
        });
        let raw_req = server.join().unwrap();
        assert!(raw_req.contains("x-goog-api-key: gm-test-key"));
        assert!(!raw_req.contains("additionalProperties"));
    }
}
