//! Collaboration state persistence, HTTP transport, token refresh, and model-token lifecycle.
use super::*;

fn path(state: &AppState) -> PathBuf {
    state.storage.directory().join(FILE_NAME)
}

fn auth_path(state: &AppState) -> PathBuf {
    state.storage.directory().join(AUTH_FILE_NAME)
}

pub(super) fn read(state: &AppState) -> Result<CollaborationState, String> {
    let file = path(state);
    if !file.is_file() {
        return Ok(CollaborationState::default());
    }
    let bytes = fs::read(file).map_err(|error| error.to_string())?;
    let mut current: CollaborationState =
        serde_json::from_slice(&bytes).map_err(|_| "协作配置文件格式无效。".to_string())?;
    if current.endpoint.is_empty() || LEGACY_ENDPOINTS.contains(&current.endpoint.as_str()) {
        current.endpoint = DEFAULT_ENDPOINT.into();
        current.enabled = true;
    }
    Ok(current)
}

pub(super) fn write(state: &AppState, value: &CollaborationState) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    capsio_core::storage::write_atomic_bytes(&path(state), &bytes)
}

pub(super) fn read_auth(state: &AppState) -> Result<Option<AuthTokens>, String> {
    let file = auth_path(state);
    if !file.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(file).map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "协作登录状态格式无效。".into())
}

pub(super) fn write_auth(state: &AppState, value: &AuthTokens) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    capsio_core::storage::write_atomic_bytes(&auth_path(state), &bytes)
}

pub(super) fn clear_auth(state: &AppState) -> Result<(), String> {
    match fs::remove_file(auth_path(state)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn normalize_endpoint(value: &str) -> Result<String, String> {
    let endpoint = value.trim().trim_end_matches('/');
    if endpoint.len() > 2048 {
        return Err("协作服务器地址过长。".into());
    }
    let parsed = tauri::Url::parse(endpoint).map_err(|_| {
        String::from(crate::error::AppError::coded(
            crate::error::ErrorKind::Failed,
            "collab.invalid_endpoint",
            "协作服务器地址格式无效。",
        ))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host().is_none() {
        return Err("协作服务器地址必须使用 http 或 https。".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("协作服务器地址不能包含账号或密码。".into());
    }
    Ok(endpoint.to_string())
}

pub(super) fn valid_token(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// This device's id and the collaboration server, for background work.
pub(crate) fn device(state: &AppState) -> Result<CollaborationState, String> {
    snapshot(state)
}

pub(super) fn snapshot(state: &AppState) -> Result<CollaborationState, String> {
    let mut current = read(state)?;
    if current.client_id.is_empty() {
        current.client_id = Uuid::new_v4().to_string();
        write(state, &current)?;
    }
    match read_auth(state)? {
        Some(auth) => {
            current.authenticated = true;
            current.user_id = Some(auth.user_id);
            current.phone = Some(auth.phone);
        }
        None => {
            current.authenticated = false;
            current.user_id = None;
            current.phone = None;
        }
    }
    Ok(current)
}

pub(super) async fn request_json(
    endpoint: &str,
    path: &str,
    method: reqwest::Method,
    token: Option<&str>,
    payload: Option<Value>,
) -> Result<Value, crate::error::AppError> {
    let url = format!("{}/v1{}", endpoint.trim_end_matches('/'), path);
    let client = crate::platform::network::shared_client().map_err(crate::error::AppError::from)?;
    // The service asks apps below its minimum version to update (server client-policy.mjs).
    let mut request = client
        .request(method, url)
        .timeout(std::time::Duration::from_secs(30))
        .header("x-capsio-version", env!("CARGO_PKG_VERSION"));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(payload) = payload {
        request = request.json(&payload);
    }
    let response = request.send().await.map_err(|error| {
        crate::error::AppError::coded(
            crate::error::ErrorKind::Transient,
            "collab.connect_failed",
            format!("协作服务器连接失败：{error}"),
        )
        .with_param("detail", error)
    })?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| crate::error::AppError::from(error.to_string()))?;
    let value: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({"error": text}));
    if !status.is_success() {
        let kind = match status.as_u16() {
            401 => crate::error::ErrorKind::Refused,
            429 | 500..=599 => crate::error::ErrorKind::Transient,
            _ => crate::error::ErrorKind::Failed,
        };
        let err = match value["error"].as_str() {
            Some(detail) => crate::error::AppError::coded(
                kind,
                "collab.http_error",
                format!("协作服务器请求失败（HTTP {status}）：{detail}"),
            )
            .with_param("status", status)
            .with_param("detail", detail),
            None => crate::error::AppError::coded(
                kind,
                "collab.http_status",
                format!("协作服务器请求失败（HTTP {status}）。"),
            )
            .with_param("status", status),
        };
        return Err(err);
    }
    Ok(value)
}

async fn refresh_auth(
    state: &AppState,
    endpoint: &str,
    current: &AuthTokens,
) -> Result<AuthTokens, crate::error::AppError> {
    let result = request_json(
        endpoint,
        "/auth/refresh",
        reqwest::Method::POST,
        None,
        Some(json!({"refreshToken": current.refresh_token})),
    )
    .await?;
    let user = result.get("user").ok_or("刷新登录状态缺少用户信息。")?;
    let next = AuthTokens {
        access_token: result["accessToken"]
            .as_str()
            .ok_or("刷新登录状态缺少访问令牌。")?
            .to_string(),
        refresh_token: result["refreshToken"]
            .as_str()
            .ok_or("刷新登录状态缺少刷新令牌。")?
            .to_string(),
        user_id: user["id"]
            .as_str()
            .ok_or("刷新登录状态缺少用户 ID。")?
            .to_string(),
        phone: user["phone"]
            .as_str()
            .ok_or("刷新登录状态缺少手机号。")?
            .to_string(),
    };
    write_auth(state, &next)?;
    Ok(next)
}

/// Refresh tokens rotate on use: two concurrent refreshes would leave the
/// second with a revoked token and sign the device out, so they take turns.
fn refresh_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// What a request says once the server has ended this device's session: a new
/// password, a forced sign-out or a disabled account deletes its refresh tokens.
pub(crate) const SESSION_ENDED: &str = "登录已失效，请重新登录。";

/// A valid access token, refreshing `stale` unless another request already did.
pub(super) async fn fresh_token(
    state: &AppState,
    endpoint: &str,
    stale: &str,
) -> Result<String, String> {
    let _turn = refresh_gate().lock().await;
    let current = read_auth(state)?.ok_or_else(|| {
        String::from(crate::error::AppError::coded(
            crate::error::ErrorKind::Refused,
            "auth.sign_in_required",
            "请先登录协作服务器。",
        ))
    })?;
    if current.access_token != stale {
        return Ok(current.access_token);
    }
    match refresh_auth(state, endpoint, &current).await {
        Ok(next) => Ok(next.access_token),
        // Signed out here too, so the app asks to sign in instead of looking offline.
        // Projects and their files stay; only the stale tokens go.
        Err(error) if error.kind() == crate::error::ErrorKind::Refused => {
            clear_auth(state)?;
            Err(crate::error::AppError::coded(
                crate::error::ErrorKind::Refused,
                "auth.session_ended",
                SESSION_ENDED,
            )
            .into())
        }
        Err(error) => Err(error.into()),
    }
}

pub(super) async fn auth_request(
    state: &AppState,
    endpoint: &str,
    path: &str,
    method: reqwest::Method,
    payload: Option<Value>,
) -> Result<Value, String> {
    let auth = read_auth(state)?.ok_or_else(|| {
        String::from(crate::error::AppError::coded(
            crate::error::ErrorKind::Refused,
            "auth.sign_in_required",
            "请先登录协作服务器。",
        ))
    })?;
    match request_json(
        endpoint,
        path,
        method.clone(),
        Some(&auth.access_token),
        payload.clone(),
    )
    .await
    {
        Err(error) if error.kind() == crate::error::ErrorKind::Refused => {
            let token = fresh_token(state, endpoint, &auth.access_token).await?;
            request_json(endpoint, path, method, Some(&token), payload)
                .await
                .map_err(Into::into)
        }
        result => result.map_err(Into::into),
    }
}

pub(super) async fn download_blob(
    state: &AppState,
    endpoint: &str,
    blob_id: &str,
) -> Result<Vec<u8>, String> {
    for attempt in 0..2 {
        let response = auth_request(
            state,
            endpoint,
            &format!("/blobs/{blob_id}"),
            reqwest::Method::GET,
            None,
        )
        .await?;
        let url = response["downloadUrl"]
            .as_str()
            .ok_or("服务器没有返回 OSS 下载地址。")?;
        let sent = sync::transfer_client()?.get(url).send().await;
        let response = match sent {
            Ok(response) => response,
            Err(error) => {
                if attempt == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                    continue;
                }
                return Err(String::from(
                    crate::error::AppError::coded(
                        crate::error::ErrorKind::Transient,
                        "sync.oss_download_failed",
                        format!("OSS 下载失败：{error}"),
                    )
                    .with_param("detail", error),
                ));
            }
        };
        if !response.status().is_success() {
            let status = response.status();
            let retryable = matches!(status.as_u16(), 403 | 408 | 429 | 500..=599);
            if attempt == 0 && retryable {
                tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                continue;
            }
            return Err(crate::error::AppError::coded(
                crate::error::ErrorKind::Transient,
                "sync.oss_download_status",
                format!("OSS 下载失败（HTTP {status}）。"),
            )
            .with_param("status", status)
            .into());
        }
        let bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(error) => {
                if attempt == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                    continue;
                }
                return Err(String::from(
                    crate::error::AppError::coded(
                        crate::error::ErrorKind::Transient,
                        "sync.oss_download_failed",
                        format!("OSS 下载失败：{error}"),
                    )
                    .with_param("detail", error),
                ));
            }
        };
        if bytes.len() as u64 > sync::MAX_FILE_BYTES {
            return Err(crate::error::AppError::coded(
                crate::error::ErrorKind::Failed,
                "sync.file_too_large",
                "协作文件超过 200 MiB 限制。",
            )
            .into());
        }
        return Ok(bytes.to_vec());
    }
    unreachable!("download_blob loop always returns within two attempts")
}

pub(super) fn content_type_for_path(path: &str) -> &'static str {
    match path
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("pdf") => "application/pdf",
        Some("md") | Some("markdown") => "text/markdown; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    }
}

/// Keeps the tokens of a sign-in response and turns collaboration on.
pub(super) fn signed_in(
    state: &AppState,
    endpoint: String,
    result: &Value,
) -> Result<CollaborationState, String> {
    let user = result.get("user").ok_or("登录响应缺少用户信息。")?;
    let auth = AuthTokens {
        access_token: result["accessToken"]
            .as_str()
            .ok_or("登录响应缺少访问令牌。")?
            .to_string(),
        refresh_token: result["refreshToken"]
            .as_str()
            .ok_or("登录响应缺少刷新令牌。")?
            .to_string(),
        user_id: user["id"]
            .as_str()
            .ok_or("登录响应缺少用户 ID。")?
            .to_string(),
        phone: user["phone"]
            .as_str()
            .ok_or("登录响应缺少手机号。")?
            .to_string(),
    };
    write_auth(state, &auth)?;
    let mut current = read(state)?;
    current.endpoint = endpoint;
    current.enabled = true;
    write(state, &current)?;
    snapshot(state)
}

fn token_expires_at(token: &str) -> Option<i64> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    serde_json::from_slice::<Value>(&bytes)
        .ok()?
        .get("exp")?
        .as_i64()
}

/// The service's address and a current access token for the signed-in user, refreshed when it
/// is about to expire.
pub(crate) async fn access(state: &AppState) -> Result<(String, String), String> {
    let auth = read_auth(state)?.ok_or("请先登录协作服务器。")?;
    let endpoint = read(state)?.endpoint;
    let expires_at = token_expires_at(&auth.access_token).unwrap_or_default();
    if expires_at > chrono::Utc::now().timestamp() + 60 {
        return Ok((endpoint, auth.access_token));
    }
    let token = fresh_token(state, &endpoint, &auth.access_token).await?;
    Ok((endpoint, token))
}

/// This device's token for the official models: (endpoint, user, token id, token).
type ModelToken = (String, String, String, String);

/// Model tokens live in memory only. Each launch asks for a new one, which
/// replaces the device's previous token on the server.
fn model_token_slot() -> &'static tokio::sync::Mutex<Option<ModelToken>> {
    static SLOT: OnceLock<tokio::sync::Mutex<Option<ModelToken>>> = OnceLock::new();
    SLOT.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// "Windows · LAB-PC" and the like, shown in the account's device list.
pub(super) fn device_name() -> String {
    let system = match std::env::consts::OS {
        "windows" => "Windows",
        "macos" => "Mac",
        "linux" => "Linux",
        other => other,
    };
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    let host: String = host.trim().chars().take(60).collect();
    if host.is_empty() {
        system.into()
    } else {
        format!("{system} · {host}")
    }
}

/// The same token, for requests the app makes itself (selection translation).
/// With `renew`, `stale` is the token the server refused: a new one is asked
/// for unless a request running alongside already replaced it.
pub(crate) async fn model_token(
    state: &AppState,
    renew: bool,
    stale: Option<&str>,
) -> Result<String, String> {
    let current = snapshot(state)?;
    let user_id = current.user_id.clone().ok_or("请先登录协作服务器。")?;
    let mut slot = model_token_slot().lock().await;
    if let Some((endpoint, user, _, token)) = slot.as_ref() {
        let replaced = stale.is_some_and(|stale| stale != token);
        if *endpoint == current.endpoint && *user == user_id && (!renew || replaced) {
            return Ok(token.clone());
        }
    }
    let result = auth_request(
        state,
        &current.endpoint,
        "/model-tokens",
        reqwest::Method::POST,
        Some(json!({"deviceId": current.client_id, "deviceName": device_name()})),
    )
    .await?;
    let token = result["token"]
        .as_str()
        .filter(|token| valid_token(token, 200))
        .ok_or("服务器没有返回官方模型令牌。")?
        .to_string();
    let id = result["id"].as_str().unwrap_or_default().to_string();
    *slot = Some((current.endpoint, user_id, id, token.clone()));
    Ok(token)
}

/// Revokes this device's model token, if it has one, when signing out.
pub(super) async fn forget_model_token(state: &AppState, endpoint: &str) {
    let taken = model_token_slot().lock().await.take();
    if let Some((_, _, id, _)) = taken.filter(|(_, _, id, _)| valid_token(id, 80)) {
        let path = format!("/model-tokens/{id}");
        let _ = auth_request(state, endpoint, &path, reqwest::Method::DELETE, None).await;
    }
}
