//! Validation, SSRF-safe PDF downloading, path sanitization, and bibliography mapping for connector.

use super::connector::ImportMeta;
use capsio_core::library::PDF_LIMIT;
use capsio_core::references::Reference;
use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Duration;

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
