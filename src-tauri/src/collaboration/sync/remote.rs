//! The two ends of a sync: this device, and the server with its pages of changes and file transfers.

use super::*;

/// The local side of a sync: this device's stores and where new folders go.
pub(crate) struct Device<'a> {
    pub storage: &'a Storage,
    pub files: &'a ResearchFiles,
    pub library: &'a LocalLibrary,
    pub device_id: String,
    /// A new device puts a synced project's literature folder under here:
    /// `Literature` in the data folder.
    pub documents: PathBuf,
}

impl Device<'_> {
    pub(super) fn data(&self) -> &Path {
        self.storage.directory()
    }
}

pub(crate) struct Page {
    pub(super) entities: Vec<Value>,
    pub(super) next_since: u64,
    pub(super) has_more: bool,
}

/// For file content to and from OSS. Files run to 200 MiB, so there is no limit on the whole
/// transfer, only on a connection that never opens or goes quiet: a stalled one would keep
/// the project "syncing" until the app restarts.
pub(crate) fn transfer_client() -> Result<reqwest::Client, String> {
    crate::platform::network::transfer_client()
}

/// Whether a direct OSS upload error looks transient (network blip, timeout, rate limit,
/// server 5xx, or expired/rejected presigned URL that a fresh presign can heal).
pub(super) fn is_transient_transfer_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    [
        "403",
        "408",
        "429",
        "500",
        "502",
        "503",
        "504",
        "timed out",
        "timeout",
        "connection",
        "reset",
        "broken pipe",
        "eof",
        "dns",
        "network",
        "temporar",
        "sync.oss_upload_failed",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Puts file content at a presigned OSS address. OSS refuses an upload without Content-Length
/// (HTTP 411), and an empty body goes out without one unless it is set: empty files such as a
/// new train.py.
pub(super) async fn put_blob(
    url: &str,
    bytes: bytes::Bytes,
    content_type: &str,
) -> Result<(), String> {
    let response = transfer_client()?
        .put(url)
        .header("content-type", content_type)
        .header(reqwest::header::CONTENT_LENGTH, bytes.len())
        .body(bytes)
        .send()
        .await
        .map_err(|error| {
            String::from(
                crate::error::AppError::coded(
                    crate::error::ErrorKind::Transient,
                    "sync.oss_upload_failed",
                    format!("OSS 上传失败：{error}"),
                )
                .with_param("detail", error),
            )
        })?;
    if !response.status().is_success() {
        return Err(crate::error::AppError::coded(
            crate::error::ErrorKind::Transient,
            "sync.oss_upload_status",
            format!("OSS 上传失败（HTTP {}）。", response.status()),
        )
        .with_param("status", response.status())
        .into());
    }
    Ok(())
}

/// The server, over HTTP in the app and in memory in tests.
pub(crate) enum Remote<'a> {
    Http {
        state: &'a crate::AppState,
        endpoint: String,
    },
    #[cfg(test)]
    Memory(&'a memory::Server),
}

/// Which sync types each server accepts, asked once per run of the app.
pub(super) static SERVER_DOMAINS: std::sync::Mutex<BTreeMap<String, Vec<String>>> =
    std::sync::Mutex::new(BTreeMap::new());

impl Remote<'_> {
    /// Whether the server takes this sync type (`syncDomains` in `/v1/client-policy`).
    /// Not knowing is an error: taken as "no", the folders of that type would be left out of
    /// this round while their earlier entries remain, and look deleted on this device.
    pub(super) async fn supports(&self, domain: &str) -> Result<bool, String> {
        match self {
            Remote::Http { endpoint, .. } => {
                let known = SERVER_DOMAINS
                    .lock()
                    .ok()
                    .and_then(|cache| cache.get(endpoint).cloned());
                let domains = match known {
                    Some(domains) => domains,
                    None => {
                        let policy = crate::collaboration::request_json(
                            endpoint,
                            "/client-policy",
                            reqwest::Method::GET,
                            None,
                            None,
                        )
                        .await
                        .map_err(|e| format!("无法确认同步服务支持哪些内容：{e}"))?;
                        let domains: Vec<String> = policy["syncDomains"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|d| d.as_str().map(str::to_owned))
                            .collect();
                        if let Ok(mut cache) = SERVER_DOMAINS.lock() {
                            cache.insert(endpoint.clone(), domains.clone());
                        }
                        domains
                    }
                };
                Ok(domains.iter().any(|d| d == domain))
            }
            #[cfg(test)]
            Remote::Memory(_) => Ok(true),
        }
    }
    pub(super) async fn pull(&self, project: &str, since: u64) -> Result<Page, String> {
        match self {
            Remote::Http { state, endpoint } => {
                let value = crate::collaboration::auth_request(
                    state,
                    endpoint,
                    &format!("/projects/{project}/entities?since={since}&limit={PULL_PAGE}"),
                    reqwest::Method::GET,
                    None,
                )
                .await?;
                Ok(Page {
                    entities: value["entities"].as_array().cloned().unwrap_or_default(),
                    next_since: value["nextSince"].as_u64().unwrap_or(since),
                    has_more: value["hasMore"] == true,
                })
            }
            #[cfg(test)]
            Remote::Memory(server) => Ok(server.pull(project, since)),
        }
    }

    pub(super) async fn push(
        &self,
        project: &str,
        device: &str,
        changes: Vec<Value>,
    ) -> Result<Value, String> {
        match self {
            Remote::Http { state, endpoint } => {
                crate::collaboration::auth_request(
                    state,
                    endpoint,
                    &format!("/projects/{project}/entities"),
                    reqwest::Method::POST,
                    Some(json!({"deviceId": device, "changes": changes})),
                )
                .await
            }
            #[cfg(test)]
            Remote::Memory(server) => Ok(server.push(project, device, &changes)),
        }
    }

    /// Store file content and return its blob id; identical content is stored once.
    /// Retries once with a fresh presigned URL on transient OSS transfer failures.
    pub(super) async fn upload(
        &self,
        project: &str,
        bytes: Vec<u8>,
        sha256: &str,
        content_type: &str,
    ) -> Result<String, String> {
        match self {
            Remote::Http { state, endpoint } => {
                let payload = bytes::Bytes::from(bytes);
                for attempt in 0..2 {
                    let presign = crate::collaboration::auth_request(
                        state,
                        endpoint,
                        &format!("/projects/{project}/blobs/presign-upload"),
                        reqwest::Method::POST,
                        Some(json!({
                            "sha256": sha256,
                            "size": payload.len(),
                            "contentType": content_type
                        })),
                    )
                    .await?;
                    let id = presign["blob"]["id"]
                        .as_str()
                        .ok_or("服务器没有返回文件标识。")?
                        .to_string();
                    if presign["existing"] == true {
                        return Ok(id);
                    }
                    let url = presign["uploadUrl"]
                        .as_str()
                        .ok_or("服务器没有返回 OSS 上传地址。")?;
                    if let Err(error) = put_blob(url, payload.clone(), content_type).await {
                        if attempt == 0 && is_transient_transfer_error(&error) {
                            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                            continue;
                        }
                        return Err(error);
                    }
                    crate::collaboration::auth_request(
                        state,
                        endpoint,
                        &format!("/blobs/{id}/complete"),
                        reqwest::Method::POST,
                        None,
                    )
                    .await?;
                    return Ok(id);
                }
                unreachable!("upload loop always returns within two attempts")
            }
            #[cfg(test)]
            Remote::Memory(server) => {
                let _ = (project, sha256, content_type);
                Ok(server.upload(bytes))
            }
        }
    }

    pub(super) async fn download(&self, blob: &str) -> Result<Vec<u8>, String> {
        match self {
            Remote::Http { state, endpoint } => {
                crate::collaboration::download_blob(state, endpoint, blob).await
            }
            #[cfg(test)]
            Remote::Memory(server) => server.download(blob),
        }
    }
}
