//! One-click paper ingestion from a DOI, arXiv ID, direct PDF URL, or academic landing page.
//!
//! Resolves bibliographic metadata via arXiv / OpenAlex / Highwire `<meta name="citation_*">` tags,
//! downloads open-access PDFs with SSRF protection (including every redirect hop), and hands back
//! validated PDF bytes + `ImportMeta` for storage in the project's literature folder.

use crate::literature::connector::{
    download_pdf, validate_pdf_bytes, validate_remote_pdf_url, ImportMeta,
};
use crate::literature::scholar::{arxiv_id, arxiv_ids, OpenAlex, Work};
use capsio_core::library::PDF_LIMIT;
use scraper::{Html, Selector};
use serde::Serialize;
use std::time::Duration;

const HTML_LIMIT: usize = 2 * 1024 * 1024;
const NO_OA_PDF: &str = "未能自动获取该论文的开放获取 PDF（可能需要机构登录或通过站点验证）。建议在浏览器中打开后，使用 Capsio 浏览器插件或下载 PDF 拖入文献库。";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportedSourcePaper {
    pub paper_id: String,
    pub path: String,
    pub filename: String,
    pub title: String,
    pub duplicate: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SourceKind {
    Arxiv(String),
    Doi(String),
    Url(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PageCitation {
    pub pdf_url: Option<String>,
    pub title: Option<String>,
    pub authors: Vec<String>,
    pub year: Option<String>,
    pub venue: Option<String>,
    pub doi: Option<String>,
    pub arxiv_id: Option<String>,
    pub abstract_text: Option<String>,
}

/// Normalizes an arXiv identifier from a bare ID, `arXiv:...`, or `arxiv.org/{abs,pdf,html}/...`.
pub(crate) fn parse_arxiv(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let without_query = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    let normalized = without_query.replace("/html/", "/abs/");
    if let Some(id) = arxiv_id(&normalized) {
        return Some(id);
    }
    let lower = without_query.to_ascii_lowercase();
    if let Some(rest) = lower
        .split("10.48550/arxiv.")
        .nth(1)
        .filter(|value| !value.is_empty())
    {
        return arxiv_id(rest);
    }
    None
}

/// Normalizes a DOI from `10.xxxx/...`, `doi:10.xxxx/...`, or `https://doi.org/10.xxxx/...`.
pub(crate) fn parse_doi(raw: &str) -> Option<String> {
    let mut text = raw.trim();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi.org/",
        "dx.doi.org/",
        "doi:",
        "DOI:",
    ] {
        if let Some(stripped) = text.strip_prefix(prefix) {
            text = stripped.trim();
            break;
        }
    }
    let clean = text
        .split(['?', '#'])
        .next()
        .unwrap_or(text)
        .trim_end_matches(['.', ',', ';', ')', ']']);
    if !clean.starts_with("10.") || clean.chars().any(char::is_whitespace) {
        return None;
    }
    let (registrant, suffix) = clean.split_once('/')?;
    let digits = registrant.strip_prefix("10.")?;
    if digits.len() >= 4
        && digits.chars().all(|c| c.is_ascii_digit() || c == '.')
        && !suffix.is_empty()
    {
        Some(clean.to_string())
    } else {
        None
    }
}

pub(crate) fn classify_source(raw: &str) -> Result<SourceKind, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入 DOI、arXiv 编号或论文链接。".into());
    }
    if let Some(id) = parse_arxiv(trimmed) {
        return Ok(SourceKind::Arxiv(id));
    }
    if let Some(doi) = parse_doi(trimmed) {
        if let Some(id) = parse_arxiv(&doi) {
            return Ok(SourceKind::Arxiv(id));
        }
        return Ok(SourceKind::Doi(doi));
    }
    let candidate = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.contains('.') && !trimmed.contains(char::is_whitespace) {
        format!("https://{trimmed}")
    } else {
        return Err("无法识别输入格式，请粘贴 DOI（如 10.1145/...）、arXiv 编号（如 2410.12361）或论文网页/PDF 链接。".into());
    };
    validate_remote_pdf_url(&candidate)?;
    Ok(SourceKind::Url(candidate))
}

fn meta_from_work(work: &Work, project_id: &str, folder: &str) -> ImportMeta {
    ImportMeta {
        project_id: project_id.to_string(),
        folder: folder.to_string(),
        filename: None,
        title: (!work.title.trim().is_empty()).then(|| work.title.trim().to_string()),
        authors: work.authors.clone(),
        year: work
            .published
            .as_deref()
            .and_then(|d| d.get(..4))
            .map(str::to_string),
        venue: work.venue.clone(),
        doi: work.doi.clone(),
        arxiv_id: work.arxiv.clone(),
        source_url: (!work.url.trim().is_empty()).then(|| work.url.trim().to_string()),
        abstract_text: (!work.summary.trim().is_empty()).then(|| work.summary.trim().to_string()),
        open_in_app: false,
    }
}

fn safe_http_client() -> Result<reqwest::Client, String> {
    crate::platform::network::client(reqwest::Client::builder())
        .user_agent("Capsio/0.6 (Academic Paper Importer)")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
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
        .map_err(|e| format!("初始化网络客户端失败：{e}"))
}

fn extract_year(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    for i in 0..bytes.len().saturating_sub(3) {
        if bytes[i..i + 4].iter().all(|b| b.is_ascii_digit()) {
            let candidate = &raw[i..i + 4];
            if candidate.starts_with("19") || candidate.starts_with("20") {
                return Some(candidate.to_string());
            }
        }
    }
    None
}

fn resolve_href(base: Option<&reqwest::Url>, href: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = match base {
        Some(b) => b.join(trimmed).ok()?,
        None => reqwest::Url::parse(trimmed).ok()?,
    };
    matches!(url.scheme(), "http" | "https").then(|| url.to_string())
}

fn host_specific_pdf_url(url: &reqwest::Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if host.ends_with("openreview.net") && url.path() == "/forum" {
        let id = url
            .query_pairs()
            .find(|(k, _)| k == "id")
            .map(|(_, v)| v.into_owned())?;
        if !id.is_empty() {
            return Some(format!("https://openreview.net/pdf?id={id}"));
        }
    }
    if host.ends_with("aclanthology.org") {
        let trimmed = url.path().trim_matches('/');
        if !trimmed.is_empty() && !trimmed.contains('/') && !trimmed.ends_with(".pdf") {
            return Some(format!("https://aclanthology.org/{trimmed}.pdf"));
        }
    }
    None
}

/// Extracts Highwire / Google Scholar citation tags and PDF links from an academic landing page.
pub(crate) fn extract_citation_meta(html: &str, base_url: &str) -> PageCitation {
    let document = Html::parse_document(html);
    let base = reqwest::Url::parse(base_url).ok();
    let meta_sel = Selector::parse("meta[name], meta[property]").expect("static selector");
    let mut out = PageCitation::default();
    let mut fallback_title: Option<String> = None;

    for el in document.select(&meta_sel) {
        let key = el
            .value()
            .attr("name")
            .or_else(|| el.value().attr("property"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let Some(content) = el
            .value()
            .attr("content")
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        match key.as_str() {
            "citation_pdf_url" if out.pdf_url.is_none() => {
                out.pdf_url = resolve_href(base.as_ref(), content);
            }
            "citation_title" if out.title.is_none() => out.title = Some(content.to_string()),
            "og:title" | "dc.title" if fallback_title.is_none() => {
                fallback_title = Some(content.to_string());
            }
            "citation_author" | "dc.creator" => out.authors.push(content.to_string()),
            "citation_publication_date" | "citation_date" | "citation_year" | "dc.date"
                if out.year.is_none() =>
            {
                out.year = extract_year(content);
            }
            "citation_journal_title" | "citation_conference_title" | "citation_inbook_title"
                if out.venue.is_none() =>
            {
                out.venue = Some(content.to_string());
            }
            "citation_doi" | "dc.identifier" if out.doi.is_none() => {
                out.doi = parse_doi(content);
            }
            "citation_arxiv_id" if out.arxiv_id.is_none() => {
                out.arxiv_id = parse_arxiv(content);
            }
            "citation_abstract" | "description" | "og:description"
                if out.abstract_text.is_none() =>
            {
                out.abstract_text = Some(content.chars().take(3000).collect());
            }
            _ => {}
        }
    }

    if out.title.is_none() {
        out.title = fallback_title.or_else(|| {
            let title_sel = Selector::parse("title").expect("static selector");
            document
                .select(&title_sel)
                .next()
                .map(|node| {
                    node.text()
                        .collect::<String>()
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .filter(|v| !v.is_empty())
        });
    }

    if out.pdf_url.is_none() {
        if let Some(base_u) = base.as_ref() {
            out.pdf_url = host_specific_pdf_url(base_u);
        }
    }

    if out.pdf_url.is_none() {
        let a_sel = Selector::parse("a[href]").expect("static selector");
        let base_host = base
            .as_ref()
            .and_then(|u| u.host_str())
            .map(str::to_ascii_lowercase);
        for a in document.select(&a_sel) {
            let Some(href) = a.value().attr("href") else {
                continue;
            };
            if out.arxiv_id.is_none() && href.contains("arxiv.org/") {
                out.arxiv_id = parse_arxiv(href);
            }
            let Some(resolved) = resolve_href(base.as_ref(), href) else {
                continue;
            };
            let lower = resolved.to_ascii_lowercase();
            let looks_pdf = lower.ends_with(".pdf") || lower.contains(".pdf?");
            if looks_pdf {
                let same_host = reqwest::Url::parse(&resolved)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
                    == base_host;
                if same_host {
                    out.pdf_url = Some(resolved);
                    break;
                }
            }
        }
    }

    out
}

enum FetchPayload {
    Pdf { final_url: String, bytes: Vec<u8> },
    Html { final_url: String, body: String },
}

async fn fetch_url_or_pdf(raw_url: &str) -> Result<FetchPayload, String> {
    let url = validate_remote_pdf_url(raw_url)?;
    let response = safe_http_client()?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("请求论文链接失败：{e}"))?;
    let final_url = response.url().to_string();
    validate_remote_pdf_url(&final_url)?;
    if !response.status().is_success() {
        return Err(format!(
            "论文页面返回 HTTP {}。",
            response.status().as_u16()
        ));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if response
        .content_length()
        .is_some_and(|size| size > PDF_LIMIT)
    {
        return Err("论文文件超过 150 MiB 限制。".into());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("读取论文响应失败：{e}"))?;
    let is_pdf_magic = bytes[..bytes.len().min(1024)]
        .windows(5)
        .any(|window| window == b"%PDF-");
    if content_type.contains("application/pdf") || is_pdf_magic {
        validate_pdf_bytes(&bytes)?;
        return Ok(FetchPayload::Pdf {
            final_url,
            bytes: bytes.to_vec(),
        });
    }
    let capped = &bytes[..bytes.len().min(HTML_LIMIT)];
    let body = String::from_utf8_lossy(capped).into_owned();
    Ok(FetchPayload::Html { final_url, body })
}

async fn import_arxiv(
    id: &str,
    project_id: &str,
    folder: &str,
) -> Result<(Vec<u8>, ImportMeta), String> {
    let work = arxiv_ids(&[id]).await.ok().and_then(|mut v| v.pop());
    let mut meta = match work.as_ref() {
        Some(w) => meta_from_work(w, project_id, folder),
        None => ImportMeta {
            project_id: project_id.to_string(),
            folder: folder.to_string(),
            arxiv_id: Some(id.to_string()),
            source_url: Some(format!("https://arxiv.org/abs/{id}")),
            venue: Some("arXiv".into()),
            ..Default::default()
        },
    };
    if meta.arxiv_id.is_none() {
        meta.arxiv_id = Some(id.to_string());
    }
    let pdf_url = work
        .as_ref()
        .and_then(|w| w.pdf_url.clone())
        .unwrap_or_else(|| format!("https://arxiv.org/pdf/{id}.pdf"));
    let bytes = match download_pdf(&pdf_url).await {
        Ok(b) => b,
        Err(_) => download_pdf(&format!("https://arxiv.org/pdf/{id}.pdf")).await?,
    };
    Ok((bytes, meta))
}

async fn import_from_landing(
    landing_url: &str,
    mut meta: ImportMeta,
) -> Result<(Vec<u8>, ImportMeta), String> {
    match fetch_url_or_pdf(landing_url).await? {
        FetchPayload::Pdf { final_url, bytes } => {
            if meta.source_url.is_none() {
                meta.source_url = Some(final_url.clone());
            }
            if meta.filename.is_none() {
                meta.filename = filename_from_url(&final_url);
            }
            Ok((bytes, meta))
        }
        FetchPayload::Html { final_url, body } => {
            let page = extract_citation_meta(&body, &final_url);
            merge_page_meta(&mut meta, &page, &final_url);
            if let Some(pdf_url) = page.pdf_url.as_deref() {
                if let Ok(bytes) = download_pdf(pdf_url).await {
                    return Ok((bytes, meta));
                }
            }
            if let Some(arxiv) = page.arxiv_id.as_deref() {
                if let Ok(bytes) = download_pdf(&format!("https://arxiv.org/pdf/{arxiv}.pdf")).await
                {
                    return Ok((bytes, meta));
                }
            }
            if let Some(doi) = page.doi.as_deref() {
                if let Ok(Some(work)) = OpenAlex::direct().doi(doi).await {
                    if let Some(pdf_url) = work.pdf_url.as_deref() {
                        if let Ok(bytes) = download_pdf(pdf_url).await {
                            return Ok((bytes, meta));
                        }
                    }
                    if let Some(arxiv) = work.arxiv.as_deref() {
                        if let Ok(bytes) =
                            download_pdf(&format!("https://arxiv.org/pdf/{arxiv}.pdf")).await
                        {
                            return Ok((bytes, meta));
                        }
                    }
                }
            }
            Err(NO_OA_PDF.into())
        }
    }
}

fn merge_page_meta(meta: &mut ImportMeta, page: &PageCitation, final_url: &str) {
    if meta.title.is_none() {
        meta.title = page.title.clone();
    }
    if meta.authors.is_empty() && !page.authors.is_empty() {
        meta.authors = page.authors.clone();
    }
    if meta.year.is_none() {
        meta.year = page.year.clone();
    }
    if meta.venue.is_none() {
        meta.venue = page.venue.clone();
    }
    if meta.doi.is_none() {
        meta.doi = page.doi.clone();
    }
    if meta.arxiv_id.is_none() {
        meta.arxiv_id = page.arxiv_id.clone();
    }
    if meta.abstract_text.is_none() {
        meta.abstract_text = page.abstract_text.clone();
    }
    if meta.source_url.is_none() {
        meta.source_url = Some(final_url.to_string());
    }
}

fn filename_from_url(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw).ok()?;
    let seg = url.path_segments()?.next_back()?.trim();
    if seg.is_empty() || seg == "pdf" {
        return None;
    }
    Some(seg.to_string())
}

/// Resolves a DOI, arXiv ID, direct PDF URL, or academic webpage URL into validated PDF bytes
/// plus bibliographic metadata.
pub(crate) async fn resolve_and_download(
    project_id: &str,
    folder: &str,
    input: &str,
) -> Result<(Vec<u8>, ImportMeta), String> {
    match classify_source(input)? {
        SourceKind::Arxiv(id) => import_arxiv(&id, project_id, folder).await,
        SourceKind::Doi(doi) => {
            let work = OpenAlex::direct().doi(&doi).await.ok().flatten();
            let mut meta = match work.as_ref() {
                Some(w) => meta_from_work(w, project_id, folder),
                None => ImportMeta {
                    project_id: project_id.to_string(),
                    folder: folder.to_string(),
                    doi: Some(doi.clone()),
                    source_url: Some(format!("https://doi.org/{doi}")),
                    ..Default::default()
                },
            };
            if meta.doi.is_none() {
                meta.doi = Some(doi.clone());
            }
            if let Some(pdf_url) = work.as_ref().and_then(|w| w.pdf_url.as_deref()) {
                if let Ok(bytes) = download_pdf(pdf_url).await {
                    return Ok((bytes, meta));
                }
            }
            if let Some(arxiv) = work.as_ref().and_then(|w| w.arxiv.as_deref()) {
                if let Ok(bytes) = download_pdf(&format!("https://arxiv.org/pdf/{arxiv}.pdf")).await
                {
                    return Ok((bytes, meta));
                }
            }
            let landing = work
                .as_ref()
                .map(|w| w.url.trim())
                .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
                .map(str::to_string)
                .unwrap_or_else(|| format!("https://doi.org/{doi}"));
            import_from_landing(&landing, meta).await
        }
        SourceKind::Url(url) => {
            if let Ok(parsed) = reqwest::Url::parse(&url) {
                if let Some(direct) = host_specific_pdf_url(&parsed) {
                    let meta = ImportMeta {
                        project_id: project_id.to_string(),
                        folder: folder.to_string(),
                        source_url: Some(url.clone()),
                        ..Default::default()
                    };
                    if let Ok((bytes, rich_meta)) = import_from_landing(&url, meta.clone()).await {
                        return Ok((bytes, rich_meta));
                    }
                    if let Ok(bytes) = download_pdf(&direct).await {
                        return Ok((bytes, meta));
                    }
                }
            }
            let meta = ImportMeta {
                project_id: project_id.to_string(),
                folder: folder.to_string(),
                source_url: Some(url.clone()),
                ..Default::default()
            };
            import_from_landing(&url, meta).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_arxiv_doi_and_urls() {
        assert_eq!(
            classify_source("2410.12361v2").unwrap(),
            SourceKind::Arxiv("2410.12361".into())
        );
        assert_eq!(
            classify_source("https://arxiv.org/html/2410.12361v1?foo=1").unwrap(),
            SourceKind::Arxiv("2410.12361".into())
        );
        assert_eq!(
            classify_source("https://doi.org/10.48550/arXiv.2410.12361").unwrap(),
            SourceKind::Arxiv("2410.12361".into())
        );
        assert_eq!(
            classify_source("doi:10.1145/3637528.3671451").unwrap(),
            SourceKind::Doi("10.1145/3637528.3671451".into())
        );
        assert_eq!(
            classify_source("https://doi.org/10.1038/s41586-021-03819-2").unwrap(),
            SourceKind::Doi("10.1038/s41586-021-03819-2".into())
        );
        assert_eq!(
            classify_source("https://openreview.net/forum?id=abc123").unwrap(),
            SourceKind::Url("https://openreview.net/forum?id=abc123".into())
        );
        assert!(classify_source("http://127.0.0.1:8080/paper.pdf").is_err());
        assert!(classify_source("not a valid input").is_err());
    }

    #[test]
    fn extracts_citation_meta_and_openreview_pdf_fallback() {
        let html = r#"<html><head>
            <meta name="citation_title" content="Scaling Laws for Neural LMs">
            <meta name="citation_author" content="Kaplan, Jared">
            <meta name="citation_author" content="McCandlish, Sam">
            <meta name="citation_publication_date" content="2020/01/23">
            <meta name="citation_conference_title" content="NeurIPS">
            <meta name="citation_doi" content="10.1234/example.42">
            <meta name="citation_pdf_url" content="/papers/scaling.pdf">
        </head><body></body></html>"#;
        let meta = extract_citation_meta(html, "https://proceedings.neurips.cc/paper/1");
        assert_eq!(meta.title.as_deref(), Some("Scaling Laws for Neural LMs"));
        assert_eq!(meta.authors, vec!["Kaplan, Jared", "McCandlish, Sam"]);
        assert_eq!(meta.year.as_deref(), Some("2020"));
        assert_eq!(meta.venue.as_deref(), Some("NeurIPS"));
        assert_eq!(meta.doi.as_deref(), Some("10.1234/example.42"));
        assert_eq!(
            meta.pdf_url.as_deref(),
            Some("https://proceedings.neurips.cc/papers/scaling.pdf")
        );

        let openreview = extract_citation_meta(
            "<html><head><title>OpenReview Paper</title></head><body></body></html>",
            "https://openreview.net/forum?id=XYZ999",
        );
        assert_eq!(
            openreview.pdf_url.as_deref(),
            Some("https://openreview.net/pdf?id=XYZ999")
        );
    }
}
