//! Collaboration: phone sign-in, remote projects and members, and project sync.
//!
//! The server address and sign-in tokens live in the data folder. `sync/`
//! keeps each synced project's files and records the same on every device.

mod client;
pub(crate) mod permissions;
mod projects;
mod sync;
use client::*;
pub(crate) use client::{access, device, model_token};
pub use projects::*;

use crate::{ipc::trusted, AppState};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::OnceLock};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use uuid::Uuid;

const FILE_NAME: &str = "collaboration.json";
const AUTH_FILE_NAME: &str = "collaboration-auth.json";
pub(crate) const DEFAULT_ENDPOINT: &str = match option_env!("CAPSIO_COLLAB_ENDPOINT") {
    Some(endpoint) => endpoint,
    None => "https://capsio.cloud",
};
/// Addresses of earlier builds; saved settings that still use one move to the default. The
/// Tencent Cloud address forwards to capsio.cloud for the builds that still call it.
const LEGACY_ENDPOINTS: &[&str] = &[
    "https://collab.example.com",
    "https://47.79.122.59",
    "https://124.221.115.83:8443",
];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CollaborationState {
    pub client_id: String,
    pub enabled: bool,
    pub endpoint: String,
    pub authenticated: bool,
    pub user_id: Option<String>,
    pub phone: Option<String>,
}

impl Default for CollaborationState {
    fn default() -> Self {
        Self {
            client_id: String::new(),
            enabled: true,
            endpoint: DEFAULT_ENDPOINT.into(),
            authenticated: false,
            user_id: None,
            phone: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthTokens {
    access_token: String,
    refresh_token: String,
    user_id: String,
    phone: String,
}

#[tauri::command]
pub fn collaboration_status<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<CollaborationState, String> {
    trusted(&view)?;
    snapshot(&state)
}

#[tauri::command]
pub fn collaboration_configure<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    endpoint: String,
    enabled: bool,
) -> Result<CollaborationState, String> {
    trusted(&view)?;
    let mut current = snapshot(&state)?;
    current.endpoint = normalize_endpoint(&endpoint)?;
    current.enabled = enabled;
    write(&state, &current)?;
    snapshot(&state)
}

#[tauri::command]
pub async fn collaboration_health<R: tauri::Runtime>(
    view: Webview<R>,
    endpoint: String,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = normalize_endpoint(&endpoint)?;
    request_json(&endpoint, "/health", reqwest::Method::GET, None, None)
        .await
        .map_err(Into::into)
}

/// Sends an error the app ran into to the service (server errors.mjs), unless
/// the service is turned off; the page checks the Settings switch first. A
/// report that doesn't arrive is dropped.
#[tauri::command]
pub async fn collaboration_report_error<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    report: Value,
) -> Result<(), String> {
    trusted(&view)?;
    let current = snapshot(&state)?;
    if !current.enabled {
        return Ok(());
    }
    let text = |key: &str, limit: usize| -> String {
        report[key]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(limit)
            .collect()
    };
    let payload = json!({
        "message": text("message", 1000),
        "stack": text("stack", 8000),
        "source": text("source", 120),
        "page": text("page", 80),
        "route": text("route", 120),
        "errorType": text("errorType", 80),
        "breadcrumbs": report.get("breadcrumbs").cloned().unwrap_or_else(|| json!([])),
        "context": report.get("context").cloned().unwrap_or_else(|| json!({})),
        "version": env!("CARGO_PKG_VERSION"),
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "device": current.client_id,
    });
    let token = read_auth(&state)?.map(|auth| auth.access_token);
    let _ = request_json(
        &current.endpoint,
        "/errors",
        reqwest::Method::POST,
        token.as_deref(),
        Some(payload),
    )
    .await;
    Ok(())
}

/// Submits explicit user feedback or a bug report (with optional scrubbed diagnostics
/// and screenshot) to the Capsio server's `/v1/feedback` endpoint.
#[tauri::command]
pub async fn collaboration_submit_feedback<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    feedback: Value,
) -> Result<Value, String> {
    trusted(&view)?;
    let current = snapshot(&state)?;
    let text = |key: &str, limit: usize| -> String {
        feedback[key]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(limit)
            .collect()
    };
    let payload = json!({
        "feedbackType": text("feedbackType", 24),
        "title": text("title", 180),
        "description": text("description", 6000),
        "route": text("route", 120),
        "page": text("page", 120),
        "contact": text("contact", 120),
        "screenshotDataUrl": feedback.get("screenshotDataUrl").and_then(|v| v.as_str()).unwrap_or_default(),
        "breadcrumbs": feedback.get("breadcrumbs").cloned().unwrap_or_else(|| json!([])),
        "recentErrors": feedback.get("recentErrors").cloned().unwrap_or_else(|| json!([])),
        "context": feedback.get("context").cloned().unwrap_or_else(|| json!({})),
        "version": env!("CARGO_PKG_VERSION"),
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "device": current.client_id,
    });
    let token = read_auth(&state)?.map(|auth| auth.access_token);
    request_json(
        &current.endpoint,
        "/feedback",
        reqwest::Method::POST,
        token.as_deref(),
        Some(payload),
    )
    .await
    .map_err(Into::into)
}

#[tauri::command]
pub async fn collaboration_send_code<R: tauri::Runtime>(
    view: Webview<R>,
    endpoint: String,
    phone: String,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = normalize_endpoint(&endpoint)?;
    request_json(
        &endpoint,
        "/auth/send-code",
        reqwest::Method::POST,
        None,
        Some(json!({"phone": phone.trim()})),
    )
    .await
    .map_err(Into::into)
}

#[tauri::command]
pub async fn collaboration_login<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    endpoint: String,
    phone: String,
    code: String,
) -> Result<CollaborationState, String> {
    trusted(&view)?;
    let endpoint = normalize_endpoint(&endpoint)?;
    let result = request_json(
        &endpoint,
        "/auth/login",
        reqwest::Method::POST,
        None,
        Some(json!({"phone": phone.trim(), "code": code.trim()})),
    )
    .await?;
    let current = signed_in(&state, endpoint, &result)?;
    // Translation runs on the official model once signed in.
    crate::translation::yita::refresh(view.app_handle());
    Ok(current)
}

/// Signs in by SMS code or password, registers, or resets the password; all four end signed in.
#[tauri::command]
pub async fn collaboration_sign_in<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    endpoint: String,
    mode: String,
    phone: String,
    code: Option<String>,
    password: Option<String>,
) -> Result<CollaborationState, String> {
    trusted(&view)?;
    let endpoint = normalize_endpoint(&endpoint)?;
    let phone = phone.trim();
    let code = code.unwrap_or_default();
    let code = code.trim();
    let password = password.unwrap_or_default();
    let (path, body) = match mode.as_str() {
        "code" => ("/auth/login", json!({"phone": phone, "code": code})),
        "password" => (
            "/auth/password-login",
            json!({"phone": phone, "password": password}),
        ),
        "register" => (
            "/auth/register",
            json!({"phone": phone, "code": code, "password": password}),
        ),
        "reset" => (
            "/auth/reset-password",
            json!({"phone": phone, "code": code, "password": password}),
        ),
        _ => {
            return Err(crate::error::AppError::coded(
                crate::error::ErrorKind::Failed,
                "auth.invalid_mode",
                "登录方式无效。",
            )
            .into())
        }
    };
    let result = request_json(&endpoint, path, reqwest::Method::POST, None, Some(body)).await?;
    let current = signed_in(&state, endpoint, &result)?;
    crate::translation::yita::refresh(view.app_handle());
    Ok(current)
}

/// The signed-in account as the server knows it, including whether it has a password.
#[tauri::command]
pub async fn collaboration_account<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = read(&state)?.endpoint;
    auth_request(&state, &endpoint, "/me", reqwest::Method::GET, None).await
}

/// How to reach the team to upgrade: the WeChat group QR code set in the admin pages.
#[tauri::command]
pub async fn collaboration_contact<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = read(&state)?.endpoint;
    auth_request(
        &state,
        &endpoint,
        "/support/contact",
        reqwest::Method::GET,
        None,
    )
    .await
}

/// Changes the account's name: what the sidebar shows and other members see.
#[tauri::command]
pub async fn collaboration_set_name<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    name: String,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = read(&state)?.endpoint;
    let payload = serde_json::json!({ "name": name });
    auth_request(
        &state,
        &endpoint,
        "/me",
        reqwest::Method::PATCH,
        Some(payload),
    )
    .await
}

#[tauri::command]
pub async fn collaboration_logout<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<CollaborationState, String> {
    trusted(&view)?;
    if let Some(auth) = read_auth(&state)? {
        let current = read(&state)?;
        forget_model_token(&state, &current.endpoint).await;
        let _ = request_json(
            &current.endpoint,
            "/auth/logout",
            reqwest::Method::POST,
            Some(&auth.access_token),
            Some(json!({"refreshToken": auth.refresh_token})),
        )
        .await;
    }
    clear_auth(&state)?;
    crate::translation::yita::refresh(view.app_handle());
    snapshot(&state)
}

#[tauri::command]
pub async fn collaboration_access_token<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    trusted(&view)?;
    access(&state).await.map(|(_, token)| token)
}

/// The token the AI assistant uses for the official models. `renew` asks for a
/// fresh one, for when the server revoked the old one.
#[tauri::command]
pub async fn collaboration_model_token<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    renew: Option<bool>,
) -> Result<String, String> {
    trusted(&view)?;
    model_token(&state, renew.unwrap_or(false), None).await
}

/// Plan, points, limits and storage of the signed-in account.
#[tauri::command]
pub async fn collaboration_billing<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = read(&state)?.endpoint;
    auth_request(
        &state,
        &endpoint,
        "/billing/summary",
        reqwest::Method::GET,
        None,
    )
    .await
}

/// Points per day and per model over the last `days` days.
#[tauri::command]
pub async fn collaboration_billing_usage<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    days: u32,
) -> Result<Value, String> {
    trusted(&view)?;
    let endpoint = read(&state)?.endpoint;
    let path = format!("/billing/usage?days={}", days.clamp(1, 90));
    auth_request(&state, &endpoint, &path, reqwest::Method::GET, None).await
}

#[tauri::command]
pub async fn collaboration_redeem<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    code: String,
) -> Result<Value, String> {
    trusted(&view)?;
    let code = code.trim();
    if code.is_empty() || code.len() > 64 {
        return Err("请输入兑换码。".into());
    }
    let endpoint = read(&state)?.endpoint;
    auth_request(
        &state,
        &endpoint,
        "/billing/redeem",
        reqwest::Method::POST,
        Some(json!({"code": code})),
    )
    .await
}

/// Devices that hold a model token for this account.
#[tauri::command]
pub async fn collaboration_devices<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    trusted(&view)?;
    let current = snapshot(&state)?;
    let mut result = auth_request(
        &state,
        &current.endpoint,
        "/model-tokens",
        reqwest::Method::GET,
        None,
    )
    .await?;
    if let Some(devices) = result["devices"].as_array_mut() {
        for device in devices {
            let this = device["deviceId"].as_str() == Some(current.client_id.as_str());
            device["current"] = json!(this);
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn collaboration_revoke_device<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    id: String,
) -> Result<Value, String> {
    trusted(&view)?;
    if !valid_token(&id, 80) {
        return Err("设备标识无效。".into());
    }
    let endpoint = read(&state)?.endpoint;
    let path = format!("/model-tokens/{id}");
    auth_request(&state, &endpoint, &path, reqwest::Method::DELETE, None).await
}

#[cfg(test)]
mod tests {
    use super::{
        content_type_for_path, device_name, normalize_endpoint, CollaborationState,
        DEFAULT_ENDPOINT,
    };

    #[test]
    fn endpoint_validation_keeps_a_clean_base_url() {
        assert_eq!(
            normalize_endpoint(" https://collab.example/ ").unwrap(),
            "https://collab.example"
        );
        assert_eq!(
            normalize_endpoint("http://127.0.0.1:8080///").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert!(normalize_endpoint("ftp://collab.example").is_err());
        assert!(normalize_endpoint("https://user:pass@collab.example").is_err());
        assert!(normalize_endpoint("not a url").is_err());
    }

    #[test]
    fn new_installs_use_the_managed_endpoint() {
        let current = CollaborationState::default();
        assert!(current.enabled);
        assert_eq!(current.endpoint, DEFAULT_ENDPOINT);
        assert!(!current.authenticated);
    }

    #[test]
    fn content_type_uses_a_safe_default() {
        assert_eq!(content_type_for_path("paper.PDF"), "application/pdf");
        assert_eq!(
            content_type_for_path("notes.md"),
            "text/markdown; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path("data.bin"),
            "application/octet-stream"
        );
    }

    fn app_state(dir: &std::path::Path) -> crate::AppState {
        std::fs::create_dir_all(dir.join("data")).unwrap();
        let storage =
            std::sync::Arc::new(capsio_core::storage::Storage::open(dir.join("data")).unwrap());
        crate::AppState {
            files: std::sync::Arc::new(capsio_core::research::ResearchFiles::new(
                storage.directory().into(),
            )),
            storage,
            legacy: dir.join("legacy"),
        }
    }

    fn signed_in(state: &crate::AppState) {
        super::write_auth(
            state,
            &super::AuthTokens {
                access_token: "old-access".into(),
                refresh_token: "old-refresh".into(),
                user_id: "u".into(),
                phone: "18200000000".into(),
            },
        )
        .unwrap();
    }

    /// A server that answers one request with `status` and a JSON error.
    fn answering(status: &'static str, error: &'static str) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 8192];
            let _ = stream.read(&mut buffer);
            let body = format!("{{\"error\":\"{error}\"}}");
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        });
        endpoint
    }

    #[test]
    fn a_refused_refresh_token_signs_this_device_out() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        signed_in(&state);
        let endpoint = answering("401 Unauthorized", "刷新令牌已失效。");
        let result =
            tauri::async_runtime::block_on(super::fresh_token(&state, &endpoint, "old-access"));
        let err = result.unwrap_err();
        assert!(err.contains("auth.session_ended") && err.contains(super::SESSION_ENDED));
        assert!(super::read_auth(&state).unwrap().is_none());
    }

    #[test]
    fn an_unreachable_server_keeps_the_sign_in() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        signed_in(&state);
        let closed = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://{}", listener.local_addr().unwrap())
        };
        let result =
            tauri::async_runtime::block_on(super::fresh_token(&state, &closed, "old-access"));
        assert!(result.unwrap_err().contains("连接失败"));
        assert!(super::read_auth(&state).unwrap().is_some());
        let endpoint = answering("502 Bad Gateway", "upstream");
        assert!(tauri::async_runtime::block_on(super::fresh_token(
            &state,
            &endpoint,
            "old-access"
        ))
        .is_err());
        assert!(super::read_auth(&state).unwrap().is_some());
    }

    #[test]
    fn device_names_say_the_system_and_stay_short() {
        let name = device_name();
        assert!(["Windows", "Mac", "Linux"]
            .iter()
            .any(|system| name.starts_with(system)));
        // The server keeps 120 characters; the host part is cut at 60.
        assert!(name.chars().count() <= 80);
    }
}
