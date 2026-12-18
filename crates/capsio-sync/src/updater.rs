//! In-app Android release update checker supporting both dedicated `android-latest.json`
//! manifests, Tauri `latest.json` (`platforms.android-aarch64`), and `capsio.cloud`
//! `/v1/client-policy` minimum/recommended client version headers.

use crate::types::AppUpdateInfo;
use chrono::Utc;
use reqwest::{Client, Url};
use serde_json::Value;
use std::cmp::Ordering;
use std::time::Duration;

pub const DEFAULT_ANDROID_UPDATE_MANIFEST: &str = match option_env!("CAPSIO_ANDROID_UPDATE_URL") {
    Some(url) => url,
    None => "https://capsio-download.oss-cn-hangzhou.aliyuncs.com/capsio/updates/preview/android-latest.json",
};

#[derive(Debug, PartialEq, Eq)]
struct ParsedVersion {
    major: u64,
    minor: u64,
    patch: u64,
    pre: String,
}

fn parse_version(raw: &str) -> ParsedVersion {
    let trimmed = raw.trim().trim_start_matches('v');
    let (core, pre) = match trimmed.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (trimmed, String::new()),
    };
    let mut nums = core.split('.').map(|part| part.parse::<u64>().unwrap_or(0));
    ParsedVersion {
        major: nums.next().unwrap_or(0),
        minor: nums.next().unwrap_or(0),
        patch: nums.next().unwrap_or(0),
        pre,
    }
}

/// Semver comparison matching `server/src/client-policy.mjs` (`0.6.0-alpha.6 < 0.6.0-alpha.7 < 0.6.0`).
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let x = parse_version(a);
    let y = parse_version(b);
    let core = (x.major, x.minor, x.patch).cmp(&(y.major, y.minor, y.patch));
    if core != Ordering::Equal {
        return core;
    }
    if x.pre == y.pre {
        return Ordering::Equal;
    }
    if x.pre.is_empty() {
        return Ordering::Greater;
    }
    if y.pre.is_empty() {
        return Ordering::Less;
    }
    compare_prerelease(&x.pre, &y.pre)
}

fn compare_prerelease(a: &str, b: &str) -> Ordering {
    let mut ax = a.split('.');
    let mut bx = b.split('.');
    loop {
        match (ax.next(), bx.next()) {
            (Some(sa), Some(sb)) => {
                let ord = match (sa.parse::<u64>(), sb.parse::<u64>()) {
                    (Ok(na), Ok(nb)) => na.cmp(&nb),
                    _ => sa.cmp(sb),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(_), None) => return Ordering::Greater,
            (None, Some(_)) => return Ordering::Less,
            (None, None) => return Ordering::Equal,
        }
    }
}

#[derive(Default)]
struct ManifestEntry {
    version: Option<String>,
    download_url: Option<String>,
    release_notes: Option<String>,
    published_at: Option<String>,
    sha256: Option<String>,
}

fn parse_manifest(value: &Value) -> ManifestEntry {
    let version = value["version"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let platform = value["platforms"]["android-aarch64"]
        .as_object()
        .or_else(|| value["platforms"]["android"].as_object());
    let download_url = value["apkUrl"]
        .as_str()
        .or_else(|| value["downloadUrl"].as_str())
        .or_else(|| value["url"].as_str())
        .or_else(|| platform.and_then(|p| p.get("url")).and_then(Value::as_str))
        .map(str::trim)
        .filter(|u| is_https_url(u))
        .map(str::to_string);
    let release_notes = value["notes"]
        .as_str()
        .or_else(|| value["releaseNotes"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let published_at = value["pub_date"]
        .as_str()
        .or_else(|| value["publishedAt"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let sha256 = value["sha256"]
        .as_str()
        .or_else(|| {
            platform
                .and_then(|p| p.get("sha256"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))
        .map(str::to_string);
    ManifestEntry {
        version,
        download_url,
        release_notes,
        published_at,
        sha256,
    }
}

fn is_https_url(raw: &str) -> bool {
    Url::parse(raw)
        .map(|u| u.scheme() == "https")
        .unwrap_or(false)
}

/// Checks both the connected server's `/v1/client-policy` and the Android release manifest.
pub async fn check_app_update(
    current_version: &str,
    server_endpoint: &str,
    manifest_url_override: Option<&str>,
) -> Result<AppUpdateInfo, String> {
    let http = Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .user_agent(format!("CapsioMobile/{current_version}"))
        .build()
        .map_err(|e| format!("初始化更新检查失败：{e}"))?;

    let mut minimum_version: Option<String> = None;
    let mut recommended_version: Option<String> = None;
    let policy_url = format!("{}/v1/client-policy", server_endpoint.trim_end_matches('/'));
    if let Ok(resp) = http.get(&policy_url).send().await {
        if resp.status().is_success() {
            if let Ok(policy) = resp.json::<Value>().await {
                minimum_version = policy["minimum"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string);
                recommended_version = policy["recommended"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string);
            }
        }
    }

    let manifest_url = manifest_url_override
        .map(str::trim)
        .filter(|s| is_https_url(s))
        .unwrap_or(DEFAULT_ANDROID_UPDATE_MANIFEST);

    let mut manifest = ManifestEntry::default();
    if let Ok(resp) = http.get(manifest_url).send().await {
        if resp.status().is_success() {
            if let Ok(json) = resp.json::<Value>().await {
                manifest = parse_manifest(&json);
            }
        }
    }

    let latest_version = match (manifest.version, recommended_version) {
        (Some(a), Some(b)) => {
            if compare_versions(&a, &b) == Ordering::Less {
                Some(b)
            } else {
                Some(a)
            }
        }
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    let update_required = minimum_version
        .as_deref()
        .is_some_and(|min| compare_versions(current_version, min) == Ordering::Less);
    let update_available = update_required
        || latest_version
            .as_deref()
            .is_some_and(|latest| compare_versions(current_version, latest) == Ordering::Less);

    Ok(AppUpdateInfo {
        current_version: current_version.to_string(),
        latest_version,
        minimum_version,
        update_available,
        update_required,
        download_url: manifest.download_url,
        release_notes: manifest.release_notes,
        published_at: manifest.published_at,
        sha256: manifest.sha256,
        checked_at: Utc::now().to_rfc3339(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compares_prerelease_and_stable_semver_versions() {
        assert_eq!(
            compare_versions("0.6.0-alpha.6", "0.6.0-alpha.7"),
            Ordering::Less
        );
        assert_eq!(
            compare_versions("0.6.0-alpha.9", "0.6.0-alpha.10"),
            Ordering::Less
        );
        assert_eq!(compare_versions("0.6.0-alpha.10", "0.6.0"), Ordering::Less);
        assert_eq!(compare_versions("0.6.0", "0.6.0"), Ordering::Equal);
        assert_eq!(compare_versions("0.7.0", "0.6.9"), Ordering::Greater);
    }

    #[test]
    fn parses_android_and_tauri_manifest_formats() {
        let dedicated = json!({
            "version": "0.6.0-alpha.7",
            "apkUrl": "https://capsio.cloud/downloads/Capsio_0.6.0-alpha.7_android_arm64_release.apk",
            "notes": "支持每日推荐流、实验看板与整文件夹离线缓存。",
            "publishedAt": "2026-12-06T12:00:00Z",
            "sha256": "a".repeat(64)
        });
        let parsed = parse_manifest(&dedicated);
        assert_eq!(parsed.version.as_deref(), Some("0.6.0-alpha.7"));
        assert!(parsed
            .download_url
            .as_deref()
            .unwrap()
            .starts_with("https://"));
        assert_eq!(parsed.sha256.as_deref(), Some("a".repeat(64).as_str()));

        let tauri_style = json!({
            "version": "0.7.0",
            "platforms": {
                "android-aarch64": {
                    "url": "https://example.com/capsio.apk"
                }
            }
        });
        let parsed2 = parse_manifest(&tauri_style);
        assert_eq!(parsed2.version.as_deref(), Some("0.7.0"));
        assert_eq!(
            parsed2.download_url.as_deref(),
            Some("https://example.com/capsio.apk")
        );

        let insecure = json!({ "version": "0.8.0", "apkUrl": "http://insecure.example/a.apk" });
        assert!(parse_manifest(&insecure).download_url.is_none());
    }
}
