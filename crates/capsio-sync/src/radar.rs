//! Daily academic recommendation feed parser and query builder backed by OpenAlex
//! (via `capsio.cloud/v1/openalex/works` proxy with automatic public fallback).

use crate::types::RadarPaper;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const STOP_WORDS: &[&str] = &[
    "the",
    "and",
    "for",
    "with",
    "from",
    "into",
    "using",
    "via",
    "towards",
    "toward",
    "based",
    "study",
    "paper",
    "survey",
    "review",
    "analysis",
    "approach",
    "method",
    "model",
    "models",
    "system",
    "systems",
    "learning",
    "deep",
    "neural",
    "network",
    "networks",
    "new",
    "novel",
    "large",
    "project",
    "research",
    "default",
    "experiment",
    "papers",
    "notes",
    "pdf",
];

/// Builds a concise search query from project metadata (`question`, `field`, `name`) and
/// existing library paper titles so recommendations work out of the box without manual setup.
pub fn derive_project_query(
    project_name: &str,
    question: Option<&str>,
    field: Option<&str>,
    paper_titles: &[String],
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(f) = field.map(str::trim).filter(|s| s.len() >= 2) {
        parts.push(f.to_string());
    }
    if let Some(q) = question.map(str::trim).filter(|s| s.len() >= 3) {
        let short: String = q.chars().take(80).collect();
        parts.push(short);
    }
    if parts.is_empty() && !paper_titles.is_empty() {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for title in paper_titles.iter().take(25) {
            let mut seen_in_title = HashSet::new();
            for raw in title.split(|c: char| !c.is_alphanumeric() && c != '-') {
                let word = raw.trim_matches('-').to_ascii_lowercase();
                if word.len() < 4
                    || word.chars().all(|c| c.is_ascii_digit())
                    || STOP_WORDS.contains(&word.as_str())
                {
                    continue;
                }
                if seen_in_title.insert(word.clone()) {
                    *counts.entry(word).or_insert(0) += 1;
                }
            }
        }
        let mut ranked: Vec<(String, usize)> = counts.into_iter().collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let top: Vec<String> = ranked.into_iter().take(4).map(|(w, _)| w).collect();
        if !top.is_empty() {
            parts.push(top.join(" "));
        }
    }
    if parts.is_empty() {
        let clean = project_name.trim();
        if !clean.is_empty() {
            parts.push(clean.to_string());
        } else {
            parts.push("machine learning".into());
        }
    }
    parts.join(" ")
}

/// Reconstructs OpenAlex's `abstract_inverted_index` map (`word -> [positions]`) into readable text.
pub fn reconstruct_abstract(index: &Value) -> String {
    let Some(map) = index.as_object() else {
        return String::new();
    };
    let mut positioned: Vec<(usize, &str)> = Vec::new();
    for (word, slots) in map {
        if let Some(arr) = slots.as_array() {
            for pos in arr {
                if let Some(i) = pos.as_u64() {
                    positioned.push((i as usize, word.as_str()));
                }
            }
        }
    }
    positioned.sort_unstable_by_key(|(pos, _)| *pos);
    let text = positioned
        .into_iter()
        .map(|(_, word)| word)
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = text.chars();
    let clipped: String = chars.by_ref().take(600).collect();
    if chars.next().is_some() {
        format!("{clipped}…")
    } else {
        clipped
    }
}

/// Parses an OpenAlex `/works` JSON response into `RadarPaper` items.
pub fn parse_openalex_works(data: &Value) -> Vec<RadarPaper> {
    let Some(results) = data["results"].as_array() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(results.len());
    for work in results {
        let title = work["display_name"]
            .as_str()
            .or_else(|| work["title"].as_str())
            .map(str::trim)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let openalex_id = work["id"]
            .as_str()
            .map(|s| s.rsplit('/').next().unwrap_or(s).to_string())
            .unwrap_or_default();
        let doi = work["doi"].as_str().map(|raw| {
            raw.trim()
                .trim_start_matches("https://doi.org/")
                .trim_start_matches("http://doi.org/")
                .to_ascii_lowercase()
        });
        let arxiv_id = extract_arxiv_from_work(work);
        let id = if let Some(ax) = &arxiv_id {
            format!("arxiv:{ax}")
        } else if let Some(d) = &doi {
            format!("doi:{d}")
        } else if !openalex_id.is_empty() {
            format!("openalex:{openalex_id}")
        } else {
            continue;
        };

        let authors = work["authorships"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|entry| {
                        entry["author"]["display_name"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .take(6)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let published = work["publication_date"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| work["publication_year"].as_u64().map(|y| y.to_string()));

        let venue = work["primary_location"]["source"]["display_name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| arxiv_id.as_ref().map(|_| "arXiv".to_string()));

        let pdf_url = work["primary_location"]["pdf_url"]
            .as_str()
            .or_else(|| work["best_oa_location"]["pdf_url"].as_str())
            .or_else(|| work["open_access"]["oa_url"].as_str())
            .map(str::trim)
            .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
            .map(str::to_string)
            .or_else(|| {
                arxiv_id
                    .as_ref()
                    .map(|ax| format!("https://arxiv.org/pdf/{ax}.pdf"))
            });

        let url = work["primary_location"]["landing_page_url"]
            .as_str()
            .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
            .map(str::to_string)
            .or_else(|| {
                arxiv_id
                    .as_ref()
                    .map(|ax| format!("https://arxiv.org/abs/{ax}"))
            })
            .or_else(|| doi.as_ref().map(|d| format!("https://doi.org/{d}")))
            .or_else(|| pdf_url.clone())
            .or_else(|| work["id"].as_str().map(str::to_string))
            .unwrap_or_default();

        let topic = work["primary_topic"]["display_name"]
            .as_str()
            .or_else(|| work["concepts"][0]["display_name"].as_str())
            .map(str::to_string);

        let abstract_text = reconstruct_abstract(&work["abstract_inverted_index"]);
        let citations = work["cited_by_count"].as_u64();

        out.push(RadarPaper {
            id,
            title: title.to_string(),
            authors,
            abstract_text,
            published,
            venue,
            doi,
            arxiv_id,
            url,
            pdf_url,
            citations,
            topic,
            saved: false,
        });
    }
    out
}

fn extract_arxiv_from_work(work: &Value) -> Option<String> {
    let mut candidates = Vec::new();
    if let Some(u) = work["primary_location"]["landing_page_url"].as_str() {
        candidates.push(u);
    }
    if let Some(u) = work["primary_location"]["pdf_url"].as_str() {
        candidates.push(u);
    }
    if let Some(u) = work["best_oa_location"]["landing_page_url"].as_str() {
        candidates.push(u);
    }
    if let Some(u) = work["open_access"]["oa_url"].as_str() {
        candidates.push(u);
    }
    if let Some(doi) = work["doi"].as_str() {
        if let Some(rest) = doi.to_ascii_lowercase().split("arxiv.").nth(1) {
            let clean = rest.trim_matches('/');
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }
    for url in candidates {
        let lower = url.to_ascii_lowercase();
        if !lower.contains("arxiv.org/") {
            continue;
        }
        for marker in ["/abs/", "/pdf/", "/html/"] {
            if let Some(pos) = lower.find(marker) {
                let tail = &url[pos + marker.len()..];
                let clean = tail
                    .split(['?', '#'])
                    .next()
                    .unwrap_or(tail)
                    .trim_matches('/')
                    .strip_suffix(".pdf")
                    .unwrap_or(tail.trim_matches('/'));
                if !clean.is_empty() {
                    return Some(clean.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reconstructs_openalex_inverted_abstract_in_word_order() {
        let idx = json!({
            "Diffusion": [0],
            "models": [1],
            "generate": [2],
            "high-resolution": [3],
            "video.": [4]
        });
        assert_eq!(
            reconstruct_abstract(&idx),
            "Diffusion models generate high-resolution video."
        );
    }

    #[test]
    fn derives_query_from_library_titles_when_project_question_is_empty() {
        let titles = vec![
            "Streaming Video Understanding with Proactive Memory".into(),
            "Proactive Streaming Assistants for Egocentric Video".into(),
            "Long-Context Video Memory Benchmark".into(),
        ];
        let query = derive_project_query("MyLab", None, None, &titles);
        assert!(query.contains("video"));
        assert!(query.contains("memory") || query.contains("proactive"));
    }

    #[test]
    fn parses_openalex_results_with_arxiv_pdf_fallback() {
        let payload = json!({
            "results": [
                {
                    "id": "https://openalex.org/W4399001",
                    "display_name": "Memento: Streaming Video Assistant",
                    "publication_date": "2026-02-10",
                    "cited_by_count": 18,
                    "doi": "https://doi.org/10.48550/arXiv.2602.01234",
                    "authorships": [
                        { "author": { "display_name": "Hongxiang Jiang" } },
                        { "author": { "display_name": "Guo Chen" } }
                    ],
                    "primary_location": {
                        "landing_page_url": "https://arxiv.org/abs/2602.01234",
                        "source": { "display_name": "ICLR 2026" }
                    },
                    "primary_topic": { "display_name": "Multimodal Video" },
                    "abstract_inverted_index": { "Proactive": [0], "video": [1], "assistant.": [2] }
                }
            ]
        });
        let items = parse_openalex_works(&payload);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "arxiv:2602.01234");
        assert_eq!(
            items[0].pdf_url.as_deref(),
            Some("https://arxiv.org/pdf/2602.01234.pdf")
        );
        assert_eq!(items[0].abstract_text, "Proactive video assistant.");
        assert_eq!(items[0].venue.as_deref(), Some("ICLR 2026"));
    }
}
