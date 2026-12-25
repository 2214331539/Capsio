//! Pure sync path, preview, radar action, and paper-record merge helpers.

use crate::client::sha256_hex;
use crate::types::{RadarFeed, SyncEntity};
use crate::TINY_METADATA_LIMIT;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(crate) fn summarize_payload(content_type: &str, bytes: &[u8]) -> String {
    if content_type == "application/pdf" {
        return format!("PDF 文件（{} KB）", (bytes.len() / 1024).max(1));
    }
    if content_type == "application/json" {
        if let Ok(val) = serde_json::from_slice::<Value>(bytes) {
            if let Some(title) = val["title"].as_str().filter(|s| !s.trim().is_empty()) {
                let text = extract_json_text(&val["content"]);
                return truncate_chars(&format!("{title}\n{text}"), 220);
            }
            if let Some(arr) = val["annotations"].as_array() {
                return format!("论文批注记录（{} 条高亮）", arr.len());
            }
        }
    }
    let text = String::from_utf8_lossy(bytes);
    truncate_chars(text.trim(), 220)
}

fn extract_json_text(node: &Value) -> String {
    let mut parts = Vec::new();
    fn walk(value: &Value, out: &mut Vec<String>) {
        if let Some(text) = value.get("text").and_then(Value::as_str) {
            out.push(text.to_string());
        }
        if let Some(children) = value.get("content").and_then(Value::as_array) {
            for child in children {
                walk(child, out);
            }
        }
    }
    walk(node, &mut parts);
    parts.join(" ")
}

fn truncate_chars(text: &str, max: usize) -> String {
    let mut chars = text.chars();
    let taken: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

pub(crate) fn apply_radar_actions(feed: &mut RadarFeed, actions: &HashMap<String, String>) {
    feed.items
        .retain(|item| actions.get(&item.id).map(String::as_str) != Some("dismissed"));
    for item in &mut feed.items {
        if actions.get(&item.id).map(String::as_str) == Some("saved") {
            item.saved = true;
        }
    }
}

pub(crate) fn is_tiny_metadata_entity(entity: &SyncEntity) -> bool {
    let size_ok = entity.size.unwrap_or(0) <= TINY_METADATA_LIMIT;
    if !size_ok {
        return false;
    }
    match entity.domain.as_str() {
        "doc" => entity.path.ends_with(".json"),
        "library" => {
            entity.path.starts_with(".scientify/papers/") && entity.path.ends_with(".json")
        }
        _ => false,
    }
}

pub(crate) fn sidecar_note_path(pdf_path: &str) -> Result<String, String> {
    if pdf_path.len() < 5 || !pdf_path.to_ascii_lowercase().ends_with(".pdf") {
        return Err("无效的论文路径。".into());
    }
    Ok(format!("{}.notes.md", &pdf_path[..pdf_path.len() - 4]))
}

pub(crate) fn paper_record_path(fingerprint: &str) -> Result<String, String> {
    if fingerprint.len() != 64 || !fingerprint.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("论文指纹无效。".into());
    }
    Ok(format!(".scientify/papers/{fingerprint}.json"))
}

pub(crate) fn sanitize_pdf_name(raw: &str) -> String {
    let tail = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let stem = tail
        .strip_suffix(".pdf")
        .or_else(|| tail.strip_suffix(".PDF"))
        .unwrap_or(tail);
    let clean = capsio_core::paths::replace_refused(stem, ' ');
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean: String = clean.chars().take(120).collect();
    let trimmed = clean.trim_matches([' ', '.']);
    let base = if trimmed.is_empty() {
        "paper".to_string()
    } else if capsio_core::paths::windows_device(trimmed) {
        format!("paper-{trimmed}")
    } else {
        trimmed.to_string()
    };
    format!("{base}.pdf")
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

/// Union-merges paper highlights by `id` while preferring non-empty reference metadata.
pub fn merge_paper_records(remote: &Value, local: &Value) -> Value {
    let mut out = if remote.is_object() {
        remote.clone()
    } else {
        json!({ "version": 1 })
    };
    if out["reference"]["title"].as_str().unwrap_or("").is_empty() && local["reference"].is_object()
    {
        out["reference"] = local["reference"].clone();
    }
    let mut merged = out["annotations"].as_array().cloned().unwrap_or_default();
    let mut seen: HashSet<String> = merged
        .iter()
        .filter_map(|item| item["id"].as_str().map(str::to_string))
        .collect();
    if let Some(local_list) = local["annotations"].as_array() {
        for item in local_list {
            let id = item["id"].as_str().unwrap_or_default();
            if id.is_empty() || seen.insert(id.to_string()) {
                merged.push(item.clone());
            }
        }
    }
    out["annotations"] = Value::Array(merged);
    // Keep sha helper imported and exercised cleanly.
    let _ = sha256_hex(b"");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_paper_annotations_without_duplicates() {
        let remote = json!({
            "version": 1,
            "reference": { "title": "Remote Title" },
            "annotations": [{ "id": "a1", "text": "one" }]
        });
        let local = json!({
            "version": 1,
            "reference": { "title": "Local Title" },
            "annotations": [
                { "id": "a1", "text": "one" },
                { "id": "a2", "text": "two" }
            ]
        });
        let merged = merge_paper_records(&remote, &local);
        assert_eq!(merged["reference"]["title"], "Remote Title");
        assert_eq!(merged["annotations"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn sanitizes_mobile_uploaded_pdf_names() {
        assert_eq!(sanitize_pdf_name("foo/bar: baz?.pdf"), "bar baz.pdf");
        assert_eq!(sanitize_pdf_name("CON.pdf"), "paper-CON.pdf");
        assert_eq!(sanitize_pdf_name("  "), "paper.pdf");
    }
}
