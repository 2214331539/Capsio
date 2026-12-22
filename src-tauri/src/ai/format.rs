//! Messages as each provider wants them: OpenAI, Anthropic, Gemini and Ollama content parts.

use super::*;

pub(super) fn content_text(content: &Value) -> Option<&str> {
    content.as_str().or_else(|| {
        content.as_array()?.iter().find_map(|part| {
            (part["type"] == "text")
                .then(|| part["text"].as_str())
                .flatten()
        })
    })
}

pub(super) fn content_has_image(content: &Value) -> bool {
    content
        .as_array()
        .is_some_and(|parts| parts.iter().any(|part| part["type"] == "image"))
}

pub(super) fn data_url(part: &Value) -> Option<String> {
    let mime = part["mimeType"]
        .as_str()
        .filter(|value| !value.is_empty())?;
    let data = part["data"].as_str().filter(|value| !value.is_empty())?;
    Some(format!("data:{mime};base64,{data}"))
}

pub(super) fn openai_content(content: &Value) -> Value {
    let Some(parts) = content.as_array() else {
        return content.clone();
    };
    Value::Array(
        parts
            .iter()
            .filter_map(|part| match part["type"].as_str() {
                Some("text") => Some(json!({"type":"text","text":part["text"]})),
                Some("image") => data_url(part).map(|url| {
                    json!({
                        "type":"image_url",
                        "image_url":{"url":url}
                    })
                }),
                _ => None,
            })
            .collect(),
    )
}

pub(super) fn openai_messages(messages: &[Message]) -> Vec<Value> {
    messages
        .iter()
        .map(|message| json!({"role":message.role,"content":openai_content(&message.content)}))
        .collect()
}

pub(super) fn anthropic_content(content: &Value) -> Value {
    let Some(parts) = content.as_array() else {
        return content.clone();
    };
    Value::Array(
        parts
            .iter()
            .filter_map(|part| match part["type"].as_str() {
                Some("text") => Some(json!({"type":"text","text":part["text"]})),
                Some("image") => {
                    let mime = part["mimeType"].as_str()?;
                    let data = part["data"].as_str()?;
                    Some(json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}}))
                }
                _ => None,
            })
            .collect(),
    )
}

pub(super) fn anthropic_message(message: &Message) -> Value {
    json!({"role":message.role,"content":anthropic_content(&message.content)})
}

pub(super) fn gemini_parts(content: &Value) -> Vec<Value> {
    let Some(parts) = content.as_array() else {
        return vec![json!({"text":content.as_str().unwrap_or_default()})];
    };
    parts
        .iter()
        .filter_map(|part| match part["type"].as_str() {
            Some("text") => Some(json!({"text":part["text"]})),
            Some("image") => {
                Some(json!({"inlineData":{"mimeType":part["mimeType"],"data":part["data"]}}))
            }
            _ => None,
        })
        .collect()
}

pub(super) fn ollama_messages(messages: &[Message]) -> Vec<Value> {
    messages
        .iter()
        .map(|message| {
            if let Some(parts) = message.content.as_array() {
                let text = parts
                    .iter()
                    .filter_map(|part| {
                        (part["type"] == "text")
                            .then(|| part["text"].as_str())
                            .flatten()
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let images = parts
                    .iter()
                    .filter_map(|part| {
                        (part["type"] == "image")
                            .then(|| part["data"].as_str())
                            .flatten()
                    })
                    .collect::<Vec<_>>();
                json!({"role":message.role,"content":text,"images":images})
            } else {
                json!({"role":message.role,"content":message.content.as_str().unwrap_or_default()})
            }
        })
        .collect()
}

/// Ordered thinking/reasoning suppression patches (cheapest first, `None` fallback last)
/// matching `translator_core.py` for one-shot tasks like selection translation and paper screening.
pub(super) fn thinking_suppression_tiers(provider: Provider, model: &str) -> Vec<Option<Value>> {
    let name = model.trim().to_ascii_lowercase();
    if name.is_empty() {
        return vec![None];
    }
    let leaf = name.rsplit('/').next().unwrap_or(&name);
    match provider {
        Provider::Openai => {
            if leaf.starts_with("gpt-5.1")
                || leaf.starts_with("gpt-5.2")
                || leaf.starts_with("gpt-5.3")
                || leaf.starts_with("gpt-5.4")
                || leaf.starts_with("gpt-6")
                || leaf.starts_with("gemini-3")
                || (leaf.contains("gemini-2.5") && leaf.contains("flash"))
            {
                vec![
                    Some(json!({"reasoning_effort": "none"})),
                    Some(json!({"reasoning_effort": "minimal"})),
                    Some(json!({"reasoning_effort": "low"})),
                    None,
                ]
            } else if leaf.starts_with("gpt-5") {
                vec![
                    Some(json!({"reasoning_effort": "minimal"})),
                    Some(json!({"reasoning_effort": "low"})),
                    None,
                ]
            } else if leaf.starts_with("o1")
                || leaf.starts_with("o3")
                || leaf.starts_with("o4")
                || leaf.starts_with("gemini-2.5")
            {
                vec![Some(json!({"reasoning_effort": "low"})), None]
            } else if leaf.starts_with("hy-mt")
                || leaf.starts_with("gpt-4")
                || leaf.starts_with("gpt-3.5")
                || leaf.starts_with("claude")
                || name.contains("deepseek-reasoner")
                || leaf.starts_with("llama")
                || leaf.starts_with("mistral")
                || leaf.starts_with("mixtral")
            {
                vec![None]
            } else if leaf.starts_with("qwen3") || leaf.starts_with("qwen-") {
                vec![
                    Some(json!({"enable_thinking": false})),
                    Some(json!({"thinking": {"type": "disabled"}})),
                    None,
                ]
            } else if (name.contains("deepseek") && !name.contains("reasoner"))
                || leaf.starts_with("glm-")
                || leaf.starts_with("doubao-")
                || leaf.starts_with("hy4")
                || leaf.starts_with("hunyuan")
                || leaf.starts_with("kimi")
                || leaf.starts_with("minimax")
                || leaf.starts_with("mimo")
                || leaf.starts_with("step-")
                || leaf.starts_with("th-")
                || name.starts_with("tokenhub/")
            {
                vec![
                    Some(json!({"thinking": {"type": "disabled"}})),
                    Some(json!({"enable_thinking": false})),
                    None,
                ]
            } else {
                // Unknown custom/proxy alias: safely probe thinking=disabled with 400 fallback.
                vec![Some(json!({"thinking": {"type": "disabled"}})), None]
            }
        }
        Provider::Gemini => {
            if name.starts_with("gemini-2.5") || name.starts_with("gemini-3") {
                vec![
                    Some(json!({"generationConfig": {"thinkingConfig": {"thinkingBudget": 0}}})),
                    None,
                ]
            } else {
                vec![None]
            }
        }
        Provider::Ollama => {
            if name.starts_with("qwen3")
                || name.starts_with("deepseek-r1")
                || name.starts_with("qwq")
            {
                vec![Some(json!({"think": false})), None]
            } else {
                vec![None]
            }
        }
        Provider::Anthropic => vec![None],
    }
}

/// Deep-merges a small JSON object patch into an outgoing request payload without clobbering sibling keys.
pub(super) fn merge_body_patch(target: &mut Value, patch: &Value) {
    if let (Some(dst), Some(src)) = (target.as_object_mut(), patch.as_object()) {
        for (key, value) in src {
            if let (Some(existing), true) = (dst.get_mut(key), value.is_object()) {
                if existing.is_object() {
                    merge_body_patch(existing, value);
                    continue;
                }
            }
            dst.insert(key.clone(), value.clone());
        }
    }
}
