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
