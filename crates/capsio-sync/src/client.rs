//! Cloud HTTP client talking to `capsio.cloud` (auth, refresh rotation, entity sync,
//! OSS signed blob transfer, and official model gateway).

use crate::store::SyncStore;
use crate::types::{
    AuthTokens, ChatMessage, ChatReply, CloudProject, OfficialModel, OfficialModelCatalog,
    SyncEntity, UserProfile,
};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

pub struct CloudClient {
    store: Arc<SyncStore>,
    api_http: Client,
    blob_http: Client,
    refresh_gate: Mutex<()>,
}

pub struct PullPage {
    pub entities: Vec<SyncEntity>,
    pub next_since: u64,
    pub has_more: bool,
    pub change_seq: u64,
}

impl CloudClient {
    pub fn new(store: Arc<SyncStore>) -> Result<Self, String> {
        let api_http = Client::builder()
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|e| format!("初始化网络客户端失败：{e}"))?;
        let blob_http = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(90))
            .build()
            .map_err(|e| format!("初始化文件传输客户端失败：{e}"))?;
        Ok(Self {
            store,
            api_http,
            blob_http,
            refresh_gate: Mutex::new(()),
        })
    }

    pub fn normalize_endpoint(raw: &str) -> Result<String, String> {
        let endpoint = raw.trim().trim_end_matches('/');
        if endpoint.is_empty() || endpoint.len() > 2048 {
            return Err("服务器地址无效。".into());
        }
        let parsed = reqwest::Url::parse(endpoint).map_err(|_| "服务器地址格式无效。")?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host().is_none() {
            return Err("服务器地址必须以 http:// 或 https:// 开头。".into());
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("服务器地址不能包含账号或密码。".into());
        }
        Ok(endpoint.to_string())
    }

    async fn raw_json(
        &self,
        endpoint: &str,
        path: &str,
        method: Method,
        bearer: Option<&str>,
        payload: Option<Value>,
    ) -> Result<(u16, Value), String> {
        let url = format!("{}/v1{}", endpoint.trim_end_matches('/'), path);
        let mut req = self
            .api_http
            .request(method, url)
            .header("x-capsio-version", env!("CARGO_PKG_VERSION"));
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        if let Some(body) = payload {
            req = req.json(&body);
        }
        let response = req
            .send()
            .await
            .map_err(|e| format!("连接 Capsio 云服务失败：{e}"))?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| format!("读取服务器响应失败：{e}"))?;
        let value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "error": text }));
        Ok((status, value))
    }

    fn check_status(status: u16, value: Value) -> Result<Value, String> {
        if (200..300).contains(&status) {
            return Ok(value);
        }
        let msg = value["error"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| format!("服务器请求失败（HTTP {status}）。"));
        Err(msg)
    }

    /// Refreshes rotated tokens safely under an async mutex so concurrent 401s never double-spend.
    async fn refresh_if_needed(&self, failed_access_token: &str) -> Result<AuthTokens, String> {
        let _guard = self.refresh_gate.lock().await;
        let current = self
            .store
            .get_auth()?
            .ok_or_else(|| "尚未登录 Capsio 账号。".to_string())?;
        // Another concurrent request already rotated the token.
        if current.access_token != failed_access_token {
            return Ok(current);
        }
        let endpoint = self.store.endpoint()?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                "/auth/refresh",
                Method::POST,
                None,
                Some(json!({ "refreshToken": current.refresh_token })),
            )
            .await?;
        if status == 401 {
            let _ = self.store.delete_kv("auth_tokens");
            return Err("登录状态已过期，请重新登录。".into());
        }
        let data = Self::check_status(status, value)?;
        let next = parse_auth_tokens(&data, current.name)?;
        self.store.set_auth(&next)?;
        Ok(next)
    }

    pub async fn auth_json(
        &self,
        path: &str,
        method: Method,
        payload: Option<Value>,
    ) -> Result<Value, String> {
        let endpoint = self.store.endpoint()?;
        let tokens = self
            .store
            .get_auth()?
            .ok_or_else(|| "请先登录 Capsio 账号。".to_string())?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                path,
                method.clone(),
                Some(&tokens.access_token),
                payload.clone(),
            )
            .await?;
        if status == 401 {
            let refreshed = self.refresh_if_needed(&tokens.access_token).await?;
            let (retry_status, retry_value) = self
                .raw_json(
                    &endpoint,
                    path,
                    method,
                    Some(&refreshed.access_token),
                    payload,
                )
                .await?;
            return Self::check_status(retry_status, retry_value);
        }
        Self::check_status(status, value)
    }

    pub async fn send_code(&self, phone: &str) -> Result<(), String> {
        let endpoint = self.store.endpoint()?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                "/auth/send-code",
                Method::POST,
                None,
                Some(json!({ "phone": phone.trim() })),
            )
            .await?;
        Self::check_status(status, value)?;
        Ok(())
    }

    pub async fn sign_in_code(&self, phone: &str, code: &str) -> Result<AuthTokens, String> {
        let endpoint = self.store.endpoint()?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                "/auth/login",
                Method::POST,
                None,
                Some(json!({ "phone": phone.trim(), "code": code.trim() })),
            )
            .await?;
        let data = Self::check_status(status, value)?;
        let tokens = parse_auth_tokens(&data, None)?;
        self.store.set_auth(&tokens)?;
        Ok(tokens)
    }

    pub async fn sign_in_password(
        &self,
        phone: &str,
        password: &str,
    ) -> Result<AuthTokens, String> {
        let endpoint = self.store.endpoint()?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                "/auth/password-login",
                Method::POST,
                None,
                Some(json!({ "phone": phone.trim(), "password": password })),
            )
            .await?;
        let data = Self::check_status(status, value)?;
        let tokens = parse_auth_tokens(&data, None)?;
        self.store.set_auth(&tokens)?;
        Ok(tokens)
    }

    pub async fn register(
        &self,
        phone: &str,
        code: &str,
        password: &str,
    ) -> Result<AuthTokens, String> {
        let endpoint = self.store.endpoint()?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                "/auth/register",
                Method::POST,
                None,
                Some(json!({ "phone": phone.trim(), "code": code.trim(), "password": password })),
            )
            .await?;
        let data = Self::check_status(status, value)?;
        let tokens = parse_auth_tokens(&data, None)?;
        self.store.set_auth(&tokens)?;
        Ok(tokens)
    }

    pub async fn reset_password(
        &self,
        phone: &str,
        code: &str,
        password: &str,
    ) -> Result<AuthTokens, String> {
        let endpoint = self.store.endpoint()?;
        let (status, value) = self
            .raw_json(
                &endpoint,
                "/auth/reset-password",
                Method::POST,
                None,
                Some(json!({ "phone": phone.trim(), "code": code.trim(), "password": password })),
            )
            .await?;
        let data = Self::check_status(status, value)?;
        let tokens = parse_auth_tokens(&data, None)?;
        self.store.set_auth(&tokens)?;
        Ok(tokens)
    }

    pub async fn sign_out(&self) -> Result<(), String> {
        if let Some(tokens) = self.store.get_auth()? {
            let _ = self
                .auth_json(
                    "/auth/logout",
                    Method::POST,
                    Some(json!({ "refreshToken": tokens.refresh_token })),
                )
                .await;
        }
        self.store.clear_auth_and_user_data()
    }

    pub async fn fetch_profile(&self) -> Result<UserProfile, String> {
        let data = self.auth_json("/me", Method::GET, None).await?;
        let profile = UserProfile {
            id: data["id"].as_str().unwrap_or_default().to_string(),
            phone: data["phone"].as_str().unwrap_or_default().to_string(),
            name: data["name"].as_str().unwrap_or_default().to_string(),
            has_password: data["hasPassword"].as_bool().unwrap_or(false),
        };
        if let Some(mut tokens) = self.store.get_auth()? {
            tokens.name = if profile.name.is_empty() {
                None
            } else {
                Some(profile.name.clone())
            };
            let _ = self.store.set_auth(&tokens);
        }
        Ok(profile)
    }

    pub async fn fetch_billing(&self) -> Result<Value, String> {
        self.auth_json("/billing/summary", Method::GET, None).await
    }

    pub async fn list_projects(&self) -> Result<Vec<CloudProject>, String> {
        let data = self.auth_json("/projects", Method::GET, None).await?;
        let list = data["projects"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                let id = item["id"].as_str()?.to_string();
                let name = item["name"].as_str().unwrap_or("未命名项目").to_string();
                Some(CloudProject {
                    id,
                    name,
                    role: item["role"].as_str().unwrap_or("viewer").to_string(),
                    owner_id: item["ownerId"].as_str().map(str::to_string),
                    color: None,
                    description: None,
                    change_seq: item["changeSeq"].as_u64().unwrap_or(0),
                    cursor: 0,
                    updated_at: item["updatedAt"].as_str().map(str::to_string),
                    synced_at: None,
                })
            })
            .collect();
        Ok(list)
    }

    pub async fn pull_entities(
        &self,
        project_id: &str,
        since: u64,
        limit: u64,
        domains: &[&str],
    ) -> Result<PullPage, String> {
        let query = if domains.is_empty() {
            format!("/projects/{project_id}/entities?since={since}&limit={limit}")
        } else {
            format!(
                "/projects/{project_id}/entities?since={since}&limit={limit}&domains={}",
                domains.join(",")
            )
        };
        let data = self.auth_json(&query, Method::GET, None).await?;
        let entities = data["entities"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(parse_sync_entity)
            .collect();
        Ok(PullPage {
            entities,
            next_since: data["nextSince"].as_u64().unwrap_or(since),
            has_more: data["hasMore"].as_bool().unwrap_or(false),
            change_seq: data["changeSeq"].as_u64().unwrap_or(0),
        })
    }

    pub async fn push_entities(
        &self,
        project_id: &str,
        device_id: &str,
        changes: Vec<Value>,
    ) -> Result<Value, String> {
        self.auth_json(
            &format!("/projects/{project_id}/entities"),
            Method::POST,
            Some(json!({ "deviceId": device_id, "changes": changes })),
        )
        .await
    }

    /// Downloads a blob from OSS via a fresh signed download URL and verifies SHA-256.
    pub async fn download_blob(
        &self,
        blob_id: &str,
        expected_sha256: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        let data = self
            .auth_json(&format!("/blobs/{blob_id}"), Method::GET, None)
            .await?;
        let url = data["downloadUrl"]
            .as_str()
            .ok_or_else(|| "服务器未返回文件下载地址。".to_string())?;
        let response = self
            .blob_http
            .get(url)
            .send()
            .await
            .map_err(|e| format!("下载云端文件失败：{e}"))?;
        if !response.status().is_success() {
            return Err(format!("下载云端文件失败（HTTP {}）。", response.status()));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|e| format!("读取下载内容失败：{e}"))?
            .to_vec();
        if let Some(expected) = expected_sha256.filter(|s| s.len() == 64) {
            let actual = sha256_hex(&bytes);
            if actual != expected {
                return Err("下载的文件校验摘要不匹配，请重试。".into());
            }
        }
        Ok(bytes)
    }

    /// Uploads a blob to OSS via presign → PUT → complete (deduplicating if already on OSS).
    pub async fn upload_blob(
        &self,
        project_id: &str,
        bytes: &[u8],
        content_type: &str,
    ) -> Result<(String, String), String> {
        let sha256 = sha256_hex(bytes);
        let presign = self
            .auth_json(
                &format!("/projects/{project_id}/blobs/presign-upload"),
                Method::POST,
                Some(json!({
                    "sha256": sha256,
                    "size": bytes.len(),
                    "contentType": content_type,
                })),
            )
            .await?;
        let blob_id = presign["blob"]["id"]
            .as_str()
            .ok_or_else(|| "云端未返回文件标识。".to_string())?
            .to_string();
        if presign["existing"].as_bool() == Some(true) {
            return Ok((blob_id, sha256));
        }
        let upload_url = presign["uploadUrl"]
            .as_str()
            .ok_or_else(|| "云端未返回上传地址。".to_string())?;
        let put = self
            .blob_http
            .put(upload_url)
            .header("content-type", content_type)
            .header(reqwest::header::CONTENT_LENGTH, bytes.len())
            .body(bytes.to_vec())
            .send()
            .await
            .map_err(|e| format!("上传文件到云端失败：{e}"))?;
        if !put.status().is_success() {
            return Err(format!("上传文件到云端失败（HTTP {}）。", put.status()));
        }
        self.auth_json(&format!("/blobs/{blob_id}/complete"), Method::POST, None)
            .await?;
        Ok((blob_id, sha256))
    }

    pub async fn list_models(&self) -> Result<OfficialModelCatalog, String> {
        let data = self.auth_json("/models", Method::GET, None).await?;
        let models = data["data"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                Some(OfficialModel {
                    id: item["id"].as_str()?.to_string(),
                    name: item["name"]
                        .as_str()
                        .unwrap_or_else(|| item["id"].as_str().unwrap_or_default())
                        .to_string(),
                    available: item["available"].as_bool().unwrap_or(true),
                    tier: item["tier"].as_str().map(str::to_string),
                })
            })
            .collect();
        Ok(OfficialModelCatalog {
            models,
            default_model: data["defaultModel"].as_str().map(str::to_string),
        })
    }

    pub async fn ask_ai(
        &self,
        model: &str,
        messages: &[ChatMessage],
        max_tokens: Option<u32>,
    ) -> Result<ChatReply, String> {
        let mut payload = json!({
            "model": model,
            "messages": messages,
            "stream": false,
        });
        if let Some(limit) = max_tokens {
            payload["max_tokens"] = json!(limit);
        }
        let data = self
            .auth_json("/chat/completions", Method::POST, Some(payload))
            .await?;
        let content = data["choices"][0]["message"]["content"]
            .as_str()
            .map(str::to_string)
            .or_else(|| {
                data["choices"][0]["message"]["content"]
                    .as_array()
                    .map(|parts| {
                        parts
                            .iter()
                            .filter_map(|p| p["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("")
                    })
            })
            .unwrap_or_default();
        if content.trim().is_empty() {
            return Err("模型未返回有效回复，请稍后重试。".into());
        }
        Ok(ChatReply {
            model: data["model"].as_str().unwrap_or(model).to_string(),
            content,
        })
    }

    /// Queries OpenAlex works via the signed-in user's `capsio.cloud/v1/openalex/works` proxy,
    /// falling back to the public OpenAlex API when the proxy is unconfigured.
    pub async fn fetch_openalex_works(
        &self,
        query: &str,
        per_page: usize,
    ) -> Result<Value, String> {
        let mut params =
            reqwest::Url::parse("https://api.openalex.org/works").map_err(|e| e.to_string())?;
        {
            let mut pairs = params.query_pairs_mut();
            pairs.append_pair("search", query);
            pairs.append_pair("per-page", &per_page.clamp(5, 25).to_string());
            pairs.append_pair("sort", "publication_date:desc");
            pairs.append_pair("filter", "type:article|preprint");
        }
        let qs = params.query().unwrap_or_default();
        match self
            .auth_json(&format!("/openalex/works?{qs}"), Method::GET, None)
            .await
        {
            Ok(data) => Ok(data),
            Err(_) => {
                let resp = self
                    .blob_http
                    .get(params)
                    .header("user-agent", "CapsioMobile/0.6 (+https://capsio.cloud)")
                    .send()
                    .await
                    .map_err(|e| format!("拉取推荐论文失败：{e}"))?;
                if !resp.status().is_success() {
                    return Err(format!("推荐服务返回 HTTP {}。", resp.status()));
                }
                resp.json::<Value>()
                    .await
                    .map_err(|e| format!("解析推荐论文列表失败：{e}"))
            }
        }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn parse_auth_tokens(data: &Value, existing_name: Option<String>) -> Result<AuthTokens, String> {
    let access_token = data["accessToken"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "登录响应缺少访问令牌。".to_string())?
        .to_string();
    let refresh_token = data["refreshToken"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "登录响应缺少刷新令牌。".to_string())?
        .to_string();
    let user_id = data["user"]["id"].as_str().unwrap_or_default().to_string();
    let phone = data["user"]["phone"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    Ok(AuthTokens {
        access_token,
        refresh_token,
        user_id,
        phone,
        name: existing_name,
    })
}

fn parse_sync_entity(item: Value) -> Option<SyncEntity> {
    Some(SyncEntity {
        domain: item["domain"].as_str()?.to_string(),
        path: item["path"].as_str()?.to_string(),
        revision: item["revision"].as_u64().unwrap_or(0),
        change_seq: item["changeSeq"].as_u64().unwrap_or(0),
        deleted: item["deleted"].as_bool().unwrap_or(false),
        hash: item["hash"].as_str().map(str::to_string),
        size: item["size"].as_u64(),
        blob_id: item["blobId"].as_str().map(str::to_string),
        content: if item["content"].is_null() {
            None
        } else {
            Some(item["content"].clone())
        },
        updated_at: item["updatedAt"].as_str().map(str::to_string),
    })
}
