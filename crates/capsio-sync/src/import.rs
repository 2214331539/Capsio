//! Academic paper URL extraction, PDF link normalization (arXiv, OpenReview, ACL Anthology,
//! bioRxiv/medRxiv, PMLR, direct PDF, or `citation_pdf_url` HTML meta), and SSRF-safe bounded
//! downloading for mobile share/link capture.

use reqwest::{Client, Url};
use std::net::IpAddr;
use std::time::Duration;

const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const MAX_PDF_BYTES: usize = 150 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FetchedPaper {
    pub filename: String,
    pub source_url: String,
    pub pdf_url: String,
    pub bytes: Vec<u8>,
}

/// Extracts the first `http://` or `https://` URL from arbitrary shared text
/// (e.g. WeChat, Chrome, X, or Google Scholar share payloads).
pub fn extract_first_url(raw: &str) -> Option<String> {
    for token in raw.split_whitespace() {
        let candidate = token
            .trim_start_matches(|c: char| {
                matches!(c, '(' | '[' | '{' | '<' | '"' | '\'' | '（' | '【' | '《')
            })
            .trim_end_matches(|c: char| {
                matches!(
                    c,
                    '.' | ','
                        | ';'
                        | ':'
                        | '!'
                        | '?'
                        | ')'
                        | ']'
                        | '}'
                        | '>'
                        | '"'
                        | '\''
                        | '）'
                        | '】'
                        | '》'
                        | '。'
                        | '，'
                )
            });
        if (candidate.starts_with("https://") || candidate.starts_with("http://"))
            && Url::parse(candidate).is_ok()
        {
            return Some(candidate.to_string());
        }
    }
    // Also handle bare arXiv IDs like `arXiv:2401.12345` or `2401.12345v2`.
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("arXiv:")
        .or_else(|| trimmed.strip_prefix("arxiv:"))
    {
        let id = rest.trim();
        if looks_like_arxiv_id(id) {
            return Some(format!("https://arxiv.org/abs/{id}"));
        }
    }
    if looks_like_arxiv_id(trimmed) {
        return Some(format!("https://arxiv.org/abs/{trimmed}"));
    }
    None
}

fn looks_like_arxiv_id(value: &str) -> bool {
    let base = value.split('v').next().unwrap_or(value);
    let Some((left, right)) = base.split_once('.') else {
        return false;
    };
    left.len() == 4
        && left.chars().all(|c| c.is_ascii_digit())
        && (4..=5).contains(&right.len())
        && right.chars().all(|c| c.is_ascii_digit())
}

/// Rejects non-HTTP(S) schemes and private/loopback hosts to prevent SSRF when fetching
/// user-shared links.
pub fn ensure_public_url(url: &Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅支持 http 或 https 论文链接。".into());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "链接缺少有效主机名。".to_string())?
        .to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return Err("不允许导入本机或内网地址。".into());
    }
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        let forbidden = match ip {
            IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_broadcast()
                    || v4.is_unspecified()
                    || v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64
            }
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00
                    || (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
        if forbidden {
            return Err("不允许导入本机或内网 IP 链接。".into());
        }
    }
    Ok(())
}

/// Converts well-known academic landing URLs directly to their canonical PDF download URL
/// along with a clean default filename stem.
pub fn resolve_known_pdf_url(url: &Url) -> Option<(String, Option<String>)> {
    let host = url.host_str()?.to_ascii_lowercase();
    let path = url.path();

    // arXiv & ar5iv
    if host == "arxiv.org"
        || host == "www.arxiv.org"
        || host == "export.arxiv.org"
        || host == "ar5iv.labs.arxiv.org"
    {
        for prefix in ["/abs/", "/pdf/", "/html/"] {
            if let Some(rest) = path.strip_prefix(prefix) {
                let id = rest
                    .trim_matches('/')
                    .strip_suffix(".pdf")
                    .unwrap_or(rest.trim_matches('/'));
                if !id.is_empty() {
                    let safe_slug = id.replace('/', "-");
                    return Some((
                        format!("https://arxiv.org/pdf/{id}.pdf"),
                        Some(format!("arXiv-{safe_slug}.pdf")),
                    ));
                }
            }
        }
    }

    // OpenReview
    if (host == "openreview.net" || host == "www.openreview.net")
        && (path == "/forum" || path == "/pdf")
    {
        let id = url
            .query_pairs()
            .find(|(k, _)| k == "id")
            .map(|(_, v)| v.into_owned())
            .filter(|v| !v.is_empty())?;
        return Some((
            format!("https://openreview.net/pdf?id={id}"),
            Some(format!("openreview-{id}.pdf")),
        ));
    }

    // ACL Anthology
    if host == "aclanthology.org" || host == "www.aclanthology.org" {
        let trimmed = path.trim_matches('/');
        if !trimmed.is_empty() && !trimmed.contains('/') {
            let stem = trimmed.strip_suffix(".pdf").unwrap_or(trimmed);
            return Some((
                format!("https://aclanthology.org/{stem}.pdf"),
                Some(format!("{stem}.pdf")),
            ));
        }
    }

    // bioRxiv / medRxiv
    if (host.ends_with("biorxiv.org") || host.ends_with("medrxiv.org"))
        && path.starts_with("/content/")
    {
        let base = path
            .trim_end_matches('/')
            .strip_suffix(".full.pdf")
            .or_else(|| path.trim_end_matches('/').strip_suffix(".full"))
            .unwrap_or(path.trim_end_matches('/'));
        let slug = base.rsplit('/').next().unwrap_or("paper");
        return Some((
            format!("https://{host}{base}.full.pdf"),
            Some(format!("{slug}.pdf")),
        ));
    }

    // Direct PDF URL
    if path.to_ascii_lowercase().ends_with(".pdf") {
        let slug = path
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        return Some((url.to_string(), slug));
    }

    None
}

/// Extracts `<meta name="citation_pdf_url">` and `<meta name="citation_title">` / `<title>`
/// from an academic landing page's HTML.
pub fn parse_html_paper_meta(html: &str, base: &Url) -> (Option<String>, Option<String>) {
    let mut pdf_url = None;
    let mut title = None;

    for tag in html.split('<') {
        let Some(end) = tag.find('>') else {
            continue;
        };
        let header = &tag[..end];
        let lower = header.to_ascii_lowercase();
        if !lower.starts_with("meta ")
            && !lower.starts_with("meta\t")
            && !lower.starts_with("meta\n")
        {
            continue;
        }
        let name = extract_attr(header, "name").or_else(|| extract_attr(header, "property"));
        let content = extract_attr(header, "content");
        if let (Some(name), Some(content)) = (name, content) {
            let key = name.trim().to_ascii_lowercase();
            let value = decode_basic_entities(content.trim());
            if value.is_empty() {
                continue;
            }
            if key == "citation_pdf_url" && pdf_url.is_none() {
                if let Ok(resolved) = base.join(&value) {
                    pdf_url = Some(resolved.to_string());
                }
            } else if (key == "citation_title" || key == "og:title") && title.is_none() {
                title = Some(value);
            }
        }
    }

    if title.is_none() {
        let lower = html.to_ascii_lowercase();
        if let Some(start) = lower.find("<title") {
            if let Some(gt) = html[start..].find('>') {
                let body_start = start + gt + 1;
                if let Some(close) = lower[body_start..].find("</title>") {
                    let raw = html[body_start..body_start + close].trim();
                    let cleaned = decode_basic_entities(raw);
                    if !cleaned.is_empty() {
                        title = Some(cleaned);
                    }
                }
            }
        }
    }

    (pdf_url, title)
}

fn extract_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = attr_name.as_bytes();
    let mut i = 0;
    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let before_ok = i == 0 || bytes[i - 1].is_ascii_whitespace();
            let mut j = i + needle.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if before_ok && j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= tag.len() {
                    return None;
                }
                let quote = bytes[j];
                if quote == b'"' || quote == b'\'' {
                    let rest = &tag[j + 1..];
                    let end = rest.find(quote as char)?;
                    return Some(rest[..end].to_string());
                } else {
                    let rest = &tag[j..];
                    let end = rest
                        .find(|c: char| c.is_ascii_whitespace() || c == '/')
                        .unwrap_or(rest.len());
                    return Some(rest[..end].to_string());
                }
            }
        }
        i += 1;
    }
    None
}

fn decode_basic_entities(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn filename_from_content_disposition(header: &str) -> Option<String> {
    for part in header.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed
            .strip_prefix("filename=")
            .or_else(|| trimmed.strip_prefix("FILENAME="))
        {
            let clean = rest.trim().trim_matches('"').trim_matches('\'');
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }
    None
}

/// Resolves and downloads a PDF paper from a shared URL or text containing a URL.
pub async fn fetch_paper_from_input(
    raw_input: &str,
    title_hint: Option<&str>,
) -> Result<FetchedPaper, String> {
    let source_str = extract_first_url(raw_input).ok_or_else(|| {
        "未识别到有效的论文链接，请粘贴 arXiv、OpenReview 或 PDF 链接。".to_string()
    })?;
    let source_url = Url::parse(&source_str).map_err(|_| "论文链接格式无效。".to_string())?;
    ensure_public_url(&source_url)?;

    let http = Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .user_agent("CapsioMobile/0.6 (+https://capsio.cloud)")
        .build()
        .map_err(|e| format!("初始化下载客户端失败：{e}"))?;

    let (pdf_url_str, mut suggested_name) = if let Some((direct, name)) =
        resolve_known_pdf_url(&source_url)
    {
        // For arXiv/OpenReview we already know the canonical PDF URL; also grab page title if no hint.
        (direct, name)
    } else {
        // Inspect the target URL first; it might be a direct PDF (Content-Type) or HTML landing page.
        let resp = http
            .get(source_url.clone())
            .send()
            .await
            .map_err(|e| format!("访问论文链接失败：{e}"))?;
        ensure_public_url(resp.url())?;
        if !resp.status().is_success() {
            return Err(format!("论文链接返回 HTTP {}。", resp.status()));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let cd_name = resp
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .and_then(filename_from_content_disposition);
        let final_url = resp.url().clone();

        if content_type.contains("application/pdf") {
            let bytes = read_bounded(resp, MAX_PDF_BYTES, "PDF 文件超过 150 MiB 限制。").await?;
            if !is_pdf_bytes(&bytes) {
                return Err("下载到的内容不是有效的 PDF 文件。".into());
            }
            let name = title_hint
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .or(cd_name)
                .or_else(|| final_url.path().rsplit('/').next().map(str::to_string))
                .unwrap_or_else(|| "paper.pdf".into());
            return Ok(FetchedPaper {
                filename: name,
                source_url: source_str,
                pdf_url: final_url.to_string(),
                bytes,
            });
        }

        let html_bytes =
            read_bounded(resp, MAX_HTML_BYTES, "网页内容过大，无法解析论文链接。").await?;
        let html = String::from_utf8_lossy(&html_bytes);
        let (meta_pdf, meta_title) = parse_html_paper_meta(&html, &final_url);
        let resolved_pdf = meta_pdf.ok_or_else(|| {
            "该网页未提供直接 PDF 下载链接（citation_pdf_url），请直接分享 PDF 链接或 arXiv / OpenReview 页面。".to_string()
        })?;
        (resolved_pdf, meta_title)
    };

    let pdf_url = Url::parse(&pdf_url_str).map_err(|_| "解析出的 PDF 地址无效。".to_string())?;
    ensure_public_url(&pdf_url)?;
    let resp = http
        .get(pdf_url.clone())
        .send()
        .await
        .map_err(|e| format!("下载论文 PDF 失败：{e}"))?;
    ensure_public_url(resp.url())?;
    if !resp.status().is_success() {
        return Err(format!("下载论文 PDF 失败（HTTP {}）。", resp.status()));
    }
    let cd_name = resp
        .headers()
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .and_then(filename_from_content_disposition);
    let bytes = read_bounded(resp, MAX_PDF_BYTES, "PDF 文件超过 150 MiB 限制。").await?;
    if !is_pdf_bytes(&bytes) {
        return Err("目标地址返回的不是有效的 PDF 文件（可能需要登录或验证码）。".into());
    }

    if let Some(hint) = title_hint.map(str::trim).filter(|s| !s.is_empty()) {
        suggested_name = Some(hint.to_string());
    }
    let filename = suggested_name
        .or(cd_name)
        .or_else(|| pdf_url.path().rsplit('/').next().map(str::to_string))
        .unwrap_or_else(|| "paper.pdf".into());

    Ok(FetchedPaper {
        filename,
        source_url: source_str,
        pdf_url: pdf_url.to_string(),
        bytes,
    })
}

fn is_pdf_bytes(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(1024)]
        .windows(5)
        .any(|w| w == b"%PDF-")
}

async fn read_bounded(
    mut resp: reqwest::Response,
    limit: usize,
    limit_err: &str,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len as usize > limit {
            return Err(limit_err.into());
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取网络内容失败：{e}"))?
    {
        if out.len() + chunk.len() > limit {
            return Err(limit_err.into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_urls_from_wechat_and_browser_share_text() {
        assert_eq!(
            extract_first_url(
                "【好论文】Attention Is All You Need (https://arxiv.org/abs/1706.03762)。"
            )
            .as_deref(),
            Some("https://arxiv.org/abs/1706.03762")
        );
        assert_eq!(
            extract_first_url("arXiv:2401.12345v2").as_deref(),
            Some("https://arxiv.org/abs/2401.12345v2")
        );
        assert!(extract_first_url("no link here").is_none());
    }

    #[test]
    fn resolves_canonical_academic_pdf_urls() {
        let arxiv = Url::parse("https://arxiv.org/abs/2401.12345v2").unwrap();
        assert_eq!(
            resolve_known_pdf_url(&arxiv),
            Some((
                "https://arxiv.org/pdf/2401.12345v2.pdf".into(),
                Some("arXiv-2401.12345v2.pdf".into())
            ))
        );
        let openreview = Url::parse("https://openreview.net/forum?id=abc123XYZ").unwrap();
        assert_eq!(
            resolve_known_pdf_url(&openreview),
            Some((
                "https://openreview.net/pdf?id=abc123XYZ".into(),
                Some("openreview-abc123XYZ.pdf".into())
            ))
        );
        let acl = Url::parse("https://aclanthology.org/2024.acl-long.1/").unwrap();
        assert_eq!(
            resolve_known_pdf_url(&acl),
            Some((
                "https://aclanthology.org/2024.acl-long.1.pdf".into(),
                Some("2024.acl-long.1.pdf".into())
            ))
        );
    }

    #[test]
    fn parses_html_citation_meta_tags() {
        let html = r#"<html><head>
            <meta name="citation_title" content="Memento: Proactive &amp; Streaming Video">
            <meta name="citation_pdf_url" content="/papers/memento.pdf">
        </head></html>"#;
        let base = Url::parse("https://iclr.cc/virtual/2026/poster/1").unwrap();
        let (pdf, title) = parse_html_paper_meta(html, &base);
        assert_eq!(pdf.as_deref(), Some("https://iclr.cc/papers/memento.pdf"));
        assert_eq!(
            title.as_deref(),
            Some("Memento: Proactive & Streaming Video")
        );
    }

    #[test]
    fn rejects_private_and_non_http_urls() {
        for bad in [
            "file:///etc/passwd",
            "http://127.0.0.1:8080/a.pdf",
            "http://localhost/paper.pdf",
            "http://192.168.1.10/paper.pdf",
            "http://10.0.0.1/paper.pdf",
            "http://[::1]/paper.pdf",
        ] {
            let url = Url::parse(bad).unwrap();
            assert!(ensure_public_url(&url).is_err(), "{bad}");
        }
        assert!(
            ensure_public_url(&Url::parse("https://arxiv.org/pdf/1706.03762.pdf").unwrap()).is_ok()
        );
    }
}
