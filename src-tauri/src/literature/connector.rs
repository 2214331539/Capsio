//! Local loopback HTTP bridge (`127.0.0.1:23128`) for the Capsio Browser Connector extension.
//!
//! Lets the browser extension discover writable Capsio projects/folders and push PDF papers
//! (either directly fetched inside the user's authenticated browser session or by URL fallback)
//! straight into a project's mounted literature folder, recording bibliography metadata and waking
//! background full-text translation.
//!
//! Security model:
//! - Binds strictly to `127.0.0.1`.
//! - Rejects non-loopback `Host` headers to prevent DNS rebinding.
//! - Rejects web page `Origin` headers (`http://`, `https://`, `null`, `file://`); only browser
//!   extension origins (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`,
//!   `edge-extension://`) or absent `Origin` (local tooling/tests) are accepted.
//! - Caps header size (64 KiB), request body (155 MiB), and concurrent connections (16).
//! - Blocks private/loopback hosts on `pdfUrl` fallback downloads (anti-SSRF).

use crate::literature::library::LibraryState;
use crate::AppState;
use base64::Engine;
use capsio_core::library::{Operation, PDF_LIMIT};
use capsio_core::references::Reference;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{Emitter, Manager};

pub const DEFAULT_PORT: u16 = 23128;
pub const PROTOCOL_VERSION: u32 = 1;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = (PDF_LIMIT as usize) + 5 * 1024 * 1024;
const MAX_CONCURRENT_CONNECTIONS: usize = 16;
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorProject {
    pub id: String,
    pub name: String,
    pub space: String,
    pub has_library: bool,
    pub folders: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportMeta {
    pub project_id: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub filename: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default)]
    pub year: Option<String>,
    #[serde(default)]
    pub venue: Option<String>,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub arxiv_id: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default, rename = "abstract")]
    pub abstract_text: Option<String>,
    #[serde(default)]
    pub open_in_app: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonImportPayload {
    #[serde(flatten)]
    meta: ImportMeta,
    #[serde(default)]
    pdf_base64: Option<String>,
    #[serde(default)]
    pdf_url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    pub ok: bool,
    pub status: String,
    pub project_id: String,
    pub paper_id: String,
    pub path: String,
    pub filename: String,
}

enum PdfSource {
    Bytes(Vec<u8>),
    Url(String),
}

trait ConnectorBackend: Send + Sync + 'static {
    fn version(&self) -> String;
    fn list_projects(&self) -> Result<Vec<ConnectorProject>, String>;
    fn import_paper(&self, meta: ImportMeta, source: PdfSource) -> Result<ImportOutcome, String>;
}

struct TauriConnectorBackend<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
}

impl<R: tauri::Runtime> ConnectorBackend for TauriConnectorBackend<R> {
    fn version(&self) -> String {
        self.app.package_info().version.to_string()
    }

    fn list_projects(&self) -> Result<Vec<ConnectorProject>, String> {
        let state = self.app.state::<AppState>();
        let Some(workspace) = state.storage.load()? else {
            return Ok(Vec::new());
        };
        let service = self.app.state::<LibraryState>().service.clone();
        let mut projects = Vec::new();
        for item in workspace["projects"].as_array().into_iter().flatten() {
            if item["archived"].as_bool().unwrap_or(false) {
                continue;
            }
            let Some(id) = item["id"].as_str().filter(|value| !value.is_empty()) else {
                continue;
            };
            if crate::collaboration::permissions::require_write(&state.storage, id, "library")
                .is_err()
            {
                continue;
            }
            let name = item["name"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("未命名项目")
                .to_string();
            let space = item["space"].as_str().unwrap_or("personal").to_string();
            let has_library = service.root(id).ok().flatten().is_some();
            let folders = if has_library {
                service
                    .operate(id, Operation::Scan)
                    .map(|scan| {
                        let mut dirs: Vec<String> = scan
                            .entries
                            .into_iter()
                            .filter(|entry| entry.directory)
                            .map(|entry| entry.path)
                            .collect();
                        dirs.sort();
                        dirs
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            projects.push(ConnectorProject {
                id: id.to_string(),
                name,
                space,
                has_library,
                folders,
            });
        }
        Ok(projects)
    }

    fn import_paper(&self, meta: ImportMeta, source: PdfSource) -> Result<ImportOutcome, String> {
        let state = self.app.state::<AppState>();
        crate::literature::library::project(&state, &meta.project_id)?;
        crate::collaboration::permissions::require_write(
            &state.storage,
            &meta.project_id,
            "library",
        )?;

        let service = self.app.state::<LibraryState>().service.clone();
        let root = service.root(&meta.project_id)?.ok_or_else(|| {
            "该项目尚未配置文献库文件夹，请先在 Capsio 中打开该项目的文献页并选择文件夹。"
                .to_string()
        })?;

        let bytes = match source {
            PdfSource::Bytes(raw) => raw,
            PdfSource::Url(url) => {
                validate_remote_pdf_url(&url)?;
                tauri::async_runtime::block_on(download_pdf(&url))?
            }
        };
        validate_pdf_bytes(&bytes)?;

        let folder = normalize_folder(&meta.folder)?;
        let safe_name = sanitize_pdf_filename(
            meta.filename.as_deref(),
            meta.title.as_deref(),
            meta.year.as_deref(),
        );

        let temp_dir = state.storage.directory().join("connector-tmp");
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("无法准备临时目录：{e}"))?;
        let temp_path = temp_dir.join(format!("{}.pdf", uuid::Uuid::new_v4()));
        std::fs::write(&temp_path, &bytes).map_err(|e| format!("写入临时 PDF 失败：{e}"))?;

        let added = (|| {
            let _lease = crate::code::Lease::write(&root)?;
            service.add_pdf(&meta.project_id, &folder, &temp_path, &safe_name, None)
        })();
        let _ = std::fs::remove_file(&temp_path);
        let (binding, is_new) = added?;

        if let Some(reference) = build_reference(&meta) {
            let _ = service.merge_record(&meta.project_id, &binding.fingerprint, &reference, &[]);
        }

        let _ = self.app.emit(
            "library-changed",
            serde_json::json!({ "projectId": meta.project_id, "error": serde_json::Value::Null }),
        );
        crate::translation::translator::wake(&self.app);

        let filename = PathBuf::from(&binding.path)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or(&safe_name)
            .to_string();

        if meta.open_in_app {
            if let Some(window) = self.app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let _ = self.app.emit(
                "connector-paper-imported",
                serde_json::json!({
                    "projectId": meta.project_id,
                    "paperId": binding.id,
                    "path": binding.path,
                    "filename": filename,
                    "duplicate": !is_new,
                }),
            );
        }

        Ok(ImportOutcome {
            ok: true,
            status: if is_new {
                "imported".to_string()
            } else {
                "duplicate".to_string()
            },
            project_id: meta.project_id,
            paper_id: binding.id,
            path: binding.path,
            filename,
        })
    }
}

/// Starts the loopback HTTP bridge on a dedicated background thread.
pub fn start<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let port = match std::env::var("CAPSIO_CONNECTOR_PORT") {
        Ok(raw) if raw.eq_ignore_ascii_case("off") || raw.trim() == "0" => return,
        Ok(raw) => raw.trim().parse::<u16>().unwrap_or(DEFAULT_PORT),
        Err(_) => DEFAULT_PORT,
    };
    let backend: Arc<dyn ConnectorBackend> = Arc::new(TauriConnectorBackend { app: app.clone() });
    let _ = std::thread::Builder::new()
        .name("capsio-connector".into())
        .spawn(move || {
            let listener = match TcpListener::bind(("127.0.0.1", port)) {
                Ok(listener) => listener,
                Err(error) => {
                    eprintln!("capsio browser connector disabled (127.0.0.1:{port} busy: {error})");
                    return;
                }
            };
            serve_listener(listener, backend);
        });
}

fn serve_listener(listener: TcpListener, backend: Arc<dyn ConnectorBackend>) {
    let bound_port = listener
        .local_addr()
        .map(|addr| addr.port())
        .unwrap_or(DEFAULT_PORT);
    let active = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let Ok(stream) = stream else {
            continue;
        };
        if active.load(Ordering::SeqCst) >= MAX_CONCURRENT_CONNECTIONS {
            let _ = write_json_response(
                stream,
                503,
                "Service Unavailable",
                None,
                &serde_json::json!({ "ok": false, "error": "本地连接器当前请求过多，请稍后重试。" }),
            );
            continue;
        }
        active.fetch_add(1, Ordering::SeqCst);
        let backend = Arc::clone(&backend);
        let active_guard = Arc::clone(&active);
        let _ = std::thread::Builder::new()
            .name("capsio-connector-req".into())
            .spawn(move || {
                struct CounterGuard(Arc<AtomicUsize>);
                impl Drop for CounterGuard {
                    fn drop(&mut self) {
                        self.0.fetch_sub(1, Ordering::SeqCst);
                    }
                }
                let _guard = CounterGuard(active_guard);
                handle_connection(stream, bound_port, backend.as_ref());
            });
    }
}

struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, (u16, &'static str, String)> {
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));

    let mut reader = BufReader::new(
        stream
            .try_clone()
            .map_err(|e| (500, "Internal Server Error", format!("连接初始化失败：{e}")))?,
    );

    let mut request_line = String::new();
    let first_len = reader
        .read_line(&mut request_line)
        .map_err(|e| (400, "Bad Request", format!("读取请求失败：{e}")))?;
    if first_len == 0 {
        return Err((400, "Bad Request", "空请求。".into()));
    }
    let mut header_bytes = first_len;
    let mut parts = request_line
        .trim_end_matches(['\r', '\n'])
        .split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| (400, "Bad Request", "缺少请求方法。".into()))?
        .to_ascii_uppercase();
    let raw_target = parts
        .next()
        .ok_or_else(|| (400, "Bad Request", "缺少请求路径。".into()))?;
    let path = raw_target
        .split('?')
        .next()
        .unwrap_or(raw_target)
        .to_string();

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| (400, "Bad Request", format!("读取请求头失败：{e}")))?;
        if read == 0 {
            break;
        }
        header_bytes += read;
        if header_bytes > MAX_HEADER_BYTES {
            return Err((
                431,
                "Request Header Fields Too Large",
                "请求头过大。".into(),
            ));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }

    if headers
        .get("expect")
        .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
    {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = stream.flush();
    }

    let content_length = headers
        .get("content-length")
        .map(|raw| {
            raw.parse::<usize>()
                .map_err(|_| (400, "Bad Request", "无效的 Content-Length。".into()))
        })
        .transpose()?
        .unwrap_or(0);

    if content_length > MAX_BODY_BYTES {
        return Err((
            413,
            "Payload Too Large",
            "上传文件超过 150 MiB 限制。".into(),
        ));
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader
            .read_exact(&mut body)
            .map_err(|e| (400, "Bad Request", format!("读取请求体失败：{e}")))?;
    }

    Ok(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn is_allowed_host(host: &str, port: u16) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == format!("127.0.0.1:{port}")
        || lower == format!("localhost:{port}")
        || lower == "127.0.0.1"
        || lower == "localhost"
}

fn validate_origin(origin: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = origin.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if raw.contains(['\r', '\n', ' ', '\t']) {
        return Err("非法请求来源。".into());
    }
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("chrome-extension://")
        || lower.starts_with("moz-extension://")
        || lower.starts_with("safari-web-extension://")
        || lower.starts_with("edge-extension://")
    {
        Ok(Some(raw.to_string()))
    } else {
        Err("仅允许 Capsio 浏览器扩展或本机应用访问该接口。".into())
    }
}

fn handle_connection(mut stream: TcpStream, port: u16, backend: &dyn ConnectorBackend) {
    let request = match read_http_request(&mut stream) {
        Ok(request) => request,
        Err((status, reason, message)) => {
            let _ = write_json_response(
                stream,
                status,
                reason,
                None,
                &serde_json::json!({ "ok": false, "error": message }),
            );
            return;
        }
    };

    let host = request
        .headers
        .get("host")
        .map(String::as_str)
        .unwrap_or("");
    if !is_allowed_host(host, port) {
        let _ = write_json_response(
            stream,
            403,
            "Forbidden",
            None,
            &serde_json::json!({ "ok": false, "error": "拒绝非本机 Host 请求。" }),
        );
        return;
    }

    let allowed_origin = match validate_origin(request.headers.get("origin").map(String::as_str)) {
        Ok(origin) => origin,
        Err(message) => {
            let _ = write_json_response(
                stream,
                403,
                "Forbidden",
                None,
                &serde_json::json!({ "ok": false, "error": message }),
            );
            return;
        }
    };

    if request.method == "OPTIONS" {
        let _ = write_preflight_response(stream, allowed_origin.as_deref());
        return;
    }

    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/v1/ping") | ("GET", "/ping") => {
            let _ = write_json_response(
                stream,
                200,
                "OK",
                allowed_origin.as_deref(),
                &serde_json::json!({
                    "ok": true,
                    "app": "Capsio",
                    "version": backend.version(),
                    "protocol": PROTOCOL_VERSION,
                    "port": port,
                }),
            );
        }
        ("GET", "/v1/projects") => match backend.list_projects() {
            Ok(projects) => {
                let _ = write_json_response(
                    stream,
                    200,
                    "OK",
                    allowed_origin.as_deref(),
                    &serde_json::json!({ "ok": true, "projects": projects }),
                );
            }
            Err(error) => {
                let _ = write_json_response(
                    stream,
                    500,
                    "Internal Server Error",
                    allowed_origin.as_deref(),
                    &serde_json::json!({ "ok": false, "error": error }),
                );
            }
        },
        ("POST", "/v1/import") => match parse_import_request(&request) {
            Ok((meta, source)) => match backend.import_paper(meta, source) {
                Ok(outcome) => {
                    let _ =
                        write_json_response(stream, 200, "OK", allowed_origin.as_deref(), &outcome);
                }
                Err(error) => {
                    let _ = write_json_response(
                        stream,
                        400,
                        "Bad Request",
                        allowed_origin.as_deref(),
                        &serde_json::json!({ "ok": false, "error": error }),
                    );
                }
            },
            Err(error) => {
                let _ = write_json_response(
                    stream,
                    400,
                    "Bad Request",
                    allowed_origin.as_deref(),
                    &serde_json::json!({ "ok": false, "error": error }),
                );
            }
        },
        _ => {
            let _ = write_json_response(
                stream,
                404,
                "Not Found",
                allowed_origin.as_deref(),
                &serde_json::json!({ "ok": false, "error": "接口不存在。" }),
            );
        }
    }
}

fn parse_import_request(request: &HttpRequest) -> Result<(ImportMeta, PdfSource), String> {
    let content_type = request
        .headers
        .get("content-type")
        .map(|v| v.to_ascii_lowercase())
        .unwrap_or_default();

    if content_type.starts_with("application/pdf")
        || content_type.starts_with("application/octet-stream")
    {
        let raw_meta = request
            .headers
            .get("x-capsio-meta")
            .ok_or_else(|| "缺少 X-Capsio-Meta 论文元数据头。".to_string())?;
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(raw_meta.trim())
            .map_err(|_| "X-Capsio-Meta Base64 解码失败。".to_string())?;
        let meta: ImportMeta =
            serde_json::from_slice(&decoded).map_err(|e| format!("论文元数据 JSON 无效：{e}"))?;
        if meta.project_id.trim().is_empty() {
            return Err("缺少目标项目 projectId。".into());
        }
        return Ok((meta, PdfSource::Bytes(request.body.clone())));
    }

    let payload: JsonImportPayload = serde_json::from_slice(&request.body)
        .map_err(|e| format!("导入请求 JSON 解析失败：{e}"))?;
    if payload.meta.project_id.trim().is_empty() {
        return Err("缺少目标项目 projectId。".into());
    }
    if let Some(raw_b64) = payload
        .pdf_base64
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .map_err(|_| "PDF Base64 数据无效。".to_string())?;
        return Ok((payload.meta, PdfSource::Bytes(bytes)));
    }
    if let Some(url) = payload
        .pdf_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Ok((payload.meta, PdfSource::Url(url.to_string())));
    }
    Err("请提供 PDF 内容或有效的 pdfUrl。".into())
}

fn write_preflight_response(mut stream: TcpStream, origin: Option<&str>) -> std::io::Result<()> {
    let mut head = String::from(
        "HTTP/1.1 204 No Content\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-Capsio-Meta\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Access-Control-Max-Age: 600\r\n\
         Vary: Origin\r\n\
         Content-Length: 0\r\n\
         Connection: close\r\n",
    );
    if let Some(origin) = origin {
        head.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.flush()
}

fn write_json_response<T: Serialize>(
    mut stream: TcpStream,
    status: u16,
    reason: &str,
    origin: Option<&str>,
    body: &T,
) -> std::io::Result<()> {
    let json = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Vary: Origin\r\n\
         Connection: close\r\n",
        json.len()
    );
    if let Some(origin) = origin {
        head.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(&json)?;
    stream.flush()
}

pub(crate) fn validate_pdf_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("收到的 PDF 文件为空。".into());
    }
    if bytes.len() as u64 > PDF_LIMIT {
        return Err("论文文件超过 150 MiB 限制。".into());
    }
    if !bytes[..bytes.len().min(1024)]
        .windows(5)
        .any(|window| window == b"%PDF-")
    {
        return Err(
            "获取到的内容不是有效的 PDF 文件（可能需要先在浏览器中登录或通过站点验证）。".into(),
        );
    }
    Ok(())
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_documentation()
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    let first = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || (first & 0xfe00) == 0xfc00
        || (first & 0xffc0) == 0xfe80
}

pub(crate) fn validate_remote_pdf_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "论文 PDF 链接格式无效。".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅支持 http 或 https 论文链接。".into());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "论文 PDF 链接缺少主机名。".to_string())?;
    let host_lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
        || host_lower.ends_with(".internal")
    {
        return Err("不允许从本机或内网地址下载论文。".into());
    }
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        let blocked = match ip {
            IpAddr::V4(v4) => is_blocked_ipv4(v4),
            IpAddr::V6(v6) => is_blocked_ipv6(v6),
        };
        if blocked {
            return Err("不允许从本机或内网 IP 下载论文。".into());
        }
    }
    Ok(url)
}

pub(crate) async fn download_pdf(raw_url: &str) -> Result<Vec<u8>, String> {
    let url = validate_remote_pdf_url(raw_url)?;
    let response = crate::platform::network::client(reqwest::Client::builder())
        .user_agent("Capsio/0.6 (Academic Paper Connector)")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                attempt.error("重定向次数过多。")
            } else if let Err(message) = validate_remote_pdf_url(attempt.url().as_str()) {
                attempt.error(message)
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| format!("初始化网络客户端失败：{e}"))?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载论文 PDF 失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "下载论文 PDF 失败（HTTP {}）。",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|size| size > PDF_LIMIT)
    {
        return Err("论文文件超过 150 MiB 限制。".into());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("读取论文 PDF 数据失败：{e}"))?;
    validate_pdf_bytes(&bytes)?;
    Ok(bytes.to_vec())
}

pub(crate) fn normalize_folder(raw: &str) -> Result<String, String> {
    let replaced = raw.trim().replace('\\', "/");
    let parts: Vec<&str> = replaced
        .split('/')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    for part in &parts {
        if matches!(*part, "." | "..")
            || part.eq_ignore_ascii_case(".scientify")
            || part.eq_ignore_ascii_case(".git")
            || !capsio_core::paths::portable_segment(part)
        {
            return Err("目标子文件夹名称无效。".into());
        }
    }
    Ok(parts.join("/"))
}

pub(crate) fn sanitize_pdf_filename(
    filename: Option<&str>,
    title: Option<&str>,
    year: Option<&str>,
) -> String {
    let candidate = filename
        .and_then(|value| value.rsplit(['/', '\\']).next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            value
                .strip_suffix(".pdf")
                .or_else(|| value.strip_suffix(".PDF"))
                .unwrap_or(value)
                .to_string()
        })
        .or_else(|| {
            let clean_title = title.map(str::trim).filter(|value| !value.is_empty())?;
            let clean_year = year
                .map(str::trim)
                .filter(|value| value.len() == 4 && value.chars().all(|c| c.is_ascii_digit()));
            Some(match clean_year {
                Some(y) if !clean_title.contains(y) => format!("{clean_title} ({y})"),
                _ => clean_title.to_string(),
            })
        })
        .unwrap_or_default();

    let clean = capsio_core::paths::replace_refused(&candidate, ' ');
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean: String = clean.chars().take(120).collect();
    let trimmed = clean.trim_matches([' ', '.']);
    let stem = if trimmed.is_empty() {
        "paper".to_string()
    } else if capsio_core::paths::windows_device(trimmed) {
        format!("paper-{trimmed}")
    } else {
        trimmed.to_string()
    };
    format!("{stem}.pdf")
}

pub(crate) fn build_reference(meta: &ImportMeta) -> Option<Reference> {
    let title = meta
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let doi = meta
        .doi
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let arxiv = meta
        .arxiv_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let url = meta
        .source_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let authors: Vec<String> = meta
        .authors
        .iter()
        .map(|author| author.trim())
        .filter(|author| !author.is_empty())
        .map(str::to_string)
        .collect();

    if title.is_none() && authors.is_empty() && doi.is_none() && arxiv.is_none() && url.is_none() {
        return None;
    }

    let mut fields = BTreeMap::new();
    if let Some(id) = arxiv.as_ref() {
        fields.insert("eprint".into(), id.clone());
        fields.insert("archivePrefix".into(), "arXiv".into());
    }

    Some(Reference {
        kind: if arxiv.is_some() {
            "misc".into()
        } else {
            "article".into()
        },
        title: title.unwrap_or_default(),
        authors,
        year: meta
            .year
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.chars().take(4).collect()),
        venue: meta
            .venue
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        doi,
        url,
        abstract_text: meta
            .abstract_text
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        fields,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use capsio_core::library::LocalLibrary;

    struct FakeBackend {
        library: Arc<LocalLibrary>,
        temp_dir: PathBuf,
        project_id: String,
    }

    impl ConnectorBackend for FakeBackend {
        fn version(&self) -> String {
            "0.6.0-test".into()
        }

        fn list_projects(&self) -> Result<Vec<ConnectorProject>, String> {
            let scan = self.library.operate(&self.project_id, Operation::Scan)?;
            let folders = scan
                .entries
                .into_iter()
                .filter(|entry| entry.directory)
                .map(|entry| entry.path)
                .collect();
            Ok(vec![ConnectorProject {
                id: self.project_id.clone(),
                name: "Diffusion Lab".into(),
                space: "personal".into(),
                has_library: true,
                folders,
            }])
        }

        fn import_paper(
            &self,
            meta: ImportMeta,
            source: PdfSource,
        ) -> Result<ImportOutcome, String> {
            if meta.project_id != self.project_id {
                return Err("项目不存在。".into());
            }
            let bytes = match source {
                PdfSource::Bytes(raw) => raw,
                PdfSource::Url(_) => return Err("测试环境不发起外网请求。".into()),
            };
            validate_pdf_bytes(&bytes)?;
            let folder = normalize_folder(&meta.folder)?;
            let safe_name = sanitize_pdf_filename(
                meta.filename.as_deref(),
                meta.title.as_deref(),
                meta.year.as_deref(),
            );
            let temp_file = self.temp_dir.join(format!("{}.pdf", uuid::Uuid::new_v4()));
            std::fs::write(&temp_file, &bytes).map_err(|e| e.to_string())?;
            let added =
                self.library
                    .add_pdf(&meta.project_id, &folder, &temp_file, &safe_name, None);
            let _ = std::fs::remove_file(&temp_file);
            let (binding, is_new) = added?;
            if let Some(reference) = build_reference(&meta) {
                self.library.merge_record(
                    &meta.project_id,
                    &binding.fingerprint,
                    &reference,
                    &[],
                )?;
            }
            let filename = PathBuf::from(&binding.path)
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or(&safe_name)
                .to_string();
            Ok(ImportOutcome {
                ok: true,
                status: if is_new { "imported" } else { "duplicate" }.into(),
                project_id: meta.project_id,
                paper_id: binding.id,
                path: binding.path,
                filename,
            })
        }
    }

    fn spawn_test_server() -> (u16, tempfile::TempDir, Arc<LocalLibrary>, String) {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let lib_dir = dir.path().join("library");
        let tmp_dir = dir.path().join("tmp");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(lib_dir.join("Agents")).unwrap();
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let library = Arc::new(LocalLibrary::new(data_dir));
        let project_id = "proj-1".to_string();
        library.mount(&project_id, &lib_dir).unwrap();

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let backend: Arc<dyn ConnectorBackend> = Arc::new(FakeBackend {
            library: Arc::clone(&library),
            temp_dir: tmp_dir,
            project_id: project_id.clone(),
        });
        std::thread::spawn(move || serve_listener(listener, backend));
        (port, dir, library, project_id)
    }

    fn raw_http(port: u16, payload: &[u8]) -> (u16, HashMap<String, String>, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.write_all(payload).unwrap();
        stream.flush().unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).unwrap();
        let text = String::from_utf8(response).unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let mut lines = head.lines();
        let status_line = lines.next().unwrap();
        let status = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        (status, headers, body.to_string())
    }

    #[test]
    fn ping_projects_and_security_headers_work_over_loopback() {
        let (port, _dir, _lib, project_id) = spawn_test_server();

        // Valid chrome-extension origin succeeds on ping and echoes ACAO.
        let req = format!(
            "GET /v1/ping HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: chrome-extension://abcdef\r\n\r\n"
        );
        let (status, headers, body) = raw_http(port, req.as_bytes());
        assert_eq!(status, 200);
        assert_eq!(
            headers
                .get("access-control-allow-origin")
                .map(String::as_str),
            Some("chrome-extension://abcdef")
        );
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["ok"], true);
        assert_eq!(json["app"], "Capsio");
        assert_eq!(json["protocol"], 1);

        // Web origin must be rejected (anti-CSRF).
        let bad_origin = format!(
            "GET /v1/projects HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\n\r\n"
        );
        let (status, _, _) = raw_http(port, bad_origin.as_bytes());
        assert_eq!(status, 403);

        // DNS rebinding Host must be rejected.
        let bad_host = "GET /v1/ping HTTP/1.1\r\nHost: evil.example\r\n\r\n";
        let (status, _, _) = raw_http(port, bad_host.as_bytes());
        assert_eq!(status, 403);

        // Preflight OPTIONS from extension succeeds with Private Network Access header.
        let preflight = format!(
            "OPTIONS /v1/import HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: moz-extension://1234\r\n\r\n"
        );
        let (status, headers, _) = raw_http(port, preflight.as_bytes());
        assert_eq!(status, 204);
        assert_eq!(
            headers
                .get("access-control-allow-private-network")
                .map(String::as_str),
            Some("true")
        );

        // Projects list returns mounted folders.
        let projects_req = format!("GET /v1/projects HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        let (status, _, body) = raw_http(port, projects_req.as_bytes());
        assert_eq!(status, 200);
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["projects"][0]["id"], project_id);
        assert_eq!(json["projects"][0]["folders"][0], "Agents");
    }

    #[test]
    fn binary_and_json_imports_deduplicate_and_save_reference_metadata() {
        let (port, _dir, library, project_id) = spawn_test_server();
        let sample_pdf = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";

        // 1. Binary application/pdf + base64 X-Capsio-Meta header.
        let meta_json = serde_json::json!({
            "projectId": project_id,
            "folder": "Agents",
            "title": "Attention: Is All You Need?",
            "authors": ["Vaswani, Ashish", "Shazeer, Noam"],
            "year": "2017",
            "arxivId": "1706.03762",
            "sourceUrl": "https://arxiv.org/abs/1706.03762"
        });
        let meta_b64 = base64::engine::general_purpose::STANDARD
            .encode(serde_json::to_vec(&meta_json).unwrap());
        let mut req = format!(
            "POST /v1/import HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Origin: chrome-extension://abcdef\r\n\
             Content-Type: application/pdf\r\n\
             X-Capsio-Meta: {meta_b64}\r\n\
             Content-Length: {}\r\n\r\n",
            sample_pdf.len()
        )
        .into_bytes();
        req.extend_from_slice(sample_pdf);

        let (status, _, body) = raw_http(port, &req);
        assert_eq!(status, 200, "unexpected body: {body}");
        let outcome: ImportOutcome = serde_json::from_str(&body).unwrap();
        assert_eq!(outcome.status, "imported");
        assert_eq!(outcome.path, "Agents/Attention Is All You Need (2017).pdf");

        // Reference metadata was merged into the paper's record.
        let record = library.record(&project_id, &outcome.paper_id).unwrap();
        assert_eq!(record["reference"]["title"], "Attention: Is All You Need?");
        assert_eq!(record["reference"]["fields"]["eprint"], "1706.03762");

        // 2. Re-importing same PDF via JSON pdfBase64 is detected as duplicate.
        let json_body = serde_json::to_vec(&serde_json::json!({
            "projectId": project_id,
            "title": "Attention: Is All You Need?",
            "pdfBase64": base64::engine::general_purpose::STANDARD.encode(sample_pdf)
        }))
        .unwrap();
        let mut req2 = format!(
            "POST /v1/import HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {}\r\n\r\n",
            json_body.len()
        )
        .into_bytes();
        req2.extend_from_slice(&json_body);

        let (status, _, body) = raw_http(port, &req2);
        assert_eq!(status, 200);
        let outcome2: ImportOutcome = serde_json::from_str(&body).unwrap();
        assert_eq!(outcome2.status, "duplicate");
        assert_eq!(outcome2.paper_id, outcome.paper_id);

        // 3. Non-PDF bytes are rejected cleanly.
        let html_body = serde_json::to_vec(&serde_json::json!({
            "projectId": project_id,
            "pdfBase64": base64::engine::general_purpose::STANDARD.encode(b"<html>login</html>")
        }))
        .unwrap();
        let mut req3 = format!(
            "POST /v1/import HTTP/1.1\r\n\
             Host: 127.0.0.1:{port}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {}\r\n\r\n",
            html_body.len()
        )
        .into_bytes();
        req3.extend_from_slice(&html_body);

        let (status, _, body) = raw_http(port, &req3);
        assert_eq!(status, 400);
        assert!(body.contains("不是有效的 PDF"));
    }

    #[test]
    fn sanitizes_filenames_and_blocks_ssrf_urls() {
        assert_eq!(
            sanitize_pdf_filename(None, Some("CON"), None),
            "paper-CON.pdf"
        );
        assert_eq!(
            sanitize_pdf_filename(Some("../evil/foo:bar?.pdf"), None, None),
            "foo bar.pdf"
        );
        assert_eq!(
            sanitize_pdf_filename(None, Some("DeepSeek-R1: Incentive"), Some("2025")),
            "DeepSeek-R1 Incentive (2025).pdf"
        );
        assert_eq!(sanitize_pdf_filename(None, Some("   "), None), "paper.pdf");

        assert!(validate_remote_pdf_url("https://arxiv.org/pdf/2501.00001.pdf").is_ok());
        assert!(validate_remote_pdf_url("http://127.0.0.1:8080/a.pdf").is_err());
        assert!(validate_remote_pdf_url("http://localhost/a.pdf").is_err());
        assert!(validate_remote_pdf_url("http://192.168.1.5/a.pdf").is_err());
        assert!(validate_remote_pdf_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_remote_pdf_url("file:///etc/passwd").is_err());
    }
}
