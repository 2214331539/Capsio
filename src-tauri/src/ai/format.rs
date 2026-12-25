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

/// Shared rule table (also loaded by Python `translator_thinking.py`) so Rust and Python
/// never drift on thinking-suppression or reasoning-effort parameters across model families.
pub(crate) const THINKING_RULES_JSON: &str = include_str!("thinking_rules.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThinkingRules {
    openai: Vec<OpenAiRule>,
    openai_fallback_suppress: Vec<Value>,
    gemini: GeminiRules,
    anthropic: AnthropicRules,
    ollama: OllamaRules,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenAiRule {
    #[serde(rename = "match")]
    matcher: String,
    #[serde(default)]
    values: Vec<String>,
    #[serde(default)]
    contains: String,
    #[serde(default)]
    not_contains: String,
    #[serde(default)]
    suppress: Vec<Value>,
    #[serde(default)]
    effort_style: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeminiRules {
    name_prefixes: Vec<String>,
    suppress: Vec<Value>,
    budgets: BTreeMap<String, u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnthropicRules {
    budgets: BTreeMap<String, u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OllamaRules {
    name_prefixes: Vec<String>,
    suppress: Vec<Value>,
    enable: Vec<Value>,
}

fn thinking_rules() -> &'static ThinkingRules {
    static RULES: std::sync::OnceLock<ThinkingRules> = std::sync::OnceLock::new();
    RULES.get_or_init(|| {
        serde_json::from_str(THINKING_RULES_JSON)
            .expect("embedded thinking_rules.json must be valid")
    })
}

fn match_openai_rule<'a>(
    rules: &'a ThinkingRules,
    name: &str,
    leaf: &str,
) -> Option<&'a OpenAiRule> {
    rules
        .openai
        .iter()
        .find(|rule| match rule.matcher.as_str() {
            "leafPrefix" => rule.values.iter().any(|prefix| leaf.starts_with(prefix)),
            "leafContainsAll" => {
                !rule.values.is_empty() && rule.values.iter().all(|part| leaf.contains(part))
            }
            "nameContains" => rule.values.iter().any(|part| name.contains(part)),
            "nameContainsNot" => {
                !rule.contains.is_empty()
                    && name.contains(&rule.contains)
                    && (rule.not_contains.is_empty() || !name.contains(&rule.not_contains))
            }
            "namePrefix" => rule.values.iter().any(|prefix| name.starts_with(prefix)),
            _ => false,
        })
}

fn with_fallback(patches: impl IntoIterator<Item = Value>) -> Vec<Option<Value>> {
    let mut out: Vec<Option<Value>> = patches.into_iter().map(Some).collect();
    out.push(None);
    out
}

/// Ordered thinking/reasoning suppression patches (cheapest first, `None` fallback last)
/// shared with `translator_thinking.py` via `thinking_rules.json`.
pub(super) fn thinking_suppression_tiers(provider: Provider, model: &str) -> Vec<Option<Value>> {
    let name = model.trim().to_ascii_lowercase();
    if name.is_empty() {
        return vec![None];
    }
    let leaf = name.rsplit('/').next().unwrap_or(&name);
    let rules = thinking_rules();
    match provider {
        Provider::Openai => match match_openai_rule(rules, &name, leaf) {
            Some(rule) => with_fallback(rule.suppress.iter().cloned()),
            None => with_fallback(rules.openai_fallback_suppress.iter().cloned()),
        },
        Provider::Gemini => {
            if rules
                .gemini
                .name_prefixes
                .iter()
                .any(|p| name.starts_with(p))
            {
                with_fallback(rules.gemini.suppress.iter().cloned())
            } else {
                vec![None]
            }
        }
        Provider::Ollama => {
            if rules
                .ollama
                .name_prefixes
                .iter()
                .any(|p| name.starts_with(p))
            {
                with_fallback(rules.ollama.suppress.iter().cloned())
            } else {
                vec![None]
            }
        }
        Provider::Anthropic => vec![None],
    }
}

/// Ordered body patches honoring `disable_thinking`, `fast`, or an explicit `reasoning_effort`
/// (`minimal` | `low` | `medium` | `high` | `xhigh`). Every non-empty list terminates with `None`
/// so unsupported providers gracefully fall back on HTTP 400.
pub(super) fn request_effort_tiers(
    provider: Provider,
    model: &str,
    disable_thinking: bool,
    fast: bool,
    reasoning_effort: Option<&str>,
) -> Vec<Option<Value>> {
    let effort = reasoning_effort
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    if disable_thinking || fast || matches!(effort.as_deref(), Some("none" | "minimal")) {
        return thinking_suppression_tiers(provider, model);
    }
    let Some(level) = effort.as_deref() else {
        return vec![None];
    };
    if !matches!(level, "low" | "medium" | "high" | "xhigh") {
        return vec![None];
    }
    let name = model.trim().to_ascii_lowercase();
    if name.is_empty() {
        return vec![None];
    }
    let leaf = name.rsplit('/').next().unwrap_or(&name);
    let rules = thinking_rules();
    match provider {
        Provider::Openai => {
            match match_openai_rule(rules, &name, leaf).map(|r| r.effort_style.as_str()) {
                Some("openaiReasoning") => {
                    if level == "xhigh" {
                        with_fallback([
                            json!({"reasoning_effort": "xhigh"}),
                            json!({"reasoning_effort": "high"}),
                        ])
                    } else {
                        with_fallback([json!({"reasoning_effort": level})])
                    }
                }
                Some("qwenThinking") => with_fallback([json!({"enable_thinking": true})]),
                Some("toggleThinking") if matches!(level, "high" | "xhigh") => {
                    with_fallback([json!({"thinking": {"type": "enabled"}})])
                }
                _ => vec![None],
            }
        }
        Provider::Anthropic => match rules.anthropic.budgets.get(level).copied() {
            Some(budget) => with_fallback([json!({
                "thinking": { "type": "enabled", "budget_tokens": budget }
            })]),
            None => vec![None],
        },
        Provider::Gemini => {
            if rules
                .gemini
                .name_prefixes
                .iter()
                .any(|p| name.starts_with(p))
            {
                match rules.gemini.budgets.get(level).copied() {
                    Some(budget) => with_fallback([json!({
                        "generationConfig": { "thinkingConfig": { "thinkingBudget": budget } }
                    })]),
                    None => vec![None],
                }
            } else {
                vec![None]
            }
        }
        Provider::Ollama => {
            if rules
                .ollama
                .name_prefixes
                .iter()
                .any(|p| name.starts_with(p))
            {
                with_fallback(rules.ollama.enable.iter().cloned())
            } else {
                vec![None]
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_thinking_rules_match_all_provider_families() {
        let gpt5 = thinking_suppression_tiers(Provider::Openai, "gpt-5.3-codex");
        assert_eq!(gpt5.len(), 4);
        assert_eq!(gpt5[0], Some(json!({"reasoning_effort": "none"})));
        assert_eq!(gpt5[3], None);

        let deepseek = thinking_suppression_tiers(Provider::Openai, "deepseek-flash");
        assert_eq!(deepseek[0], Some(json!({"thinking": {"type": "disabled"}})));
        assert_eq!(deepseek[1], Some(json!({"enable_thinking": false})));
        assert_eq!(deepseek[2], None);

        let claude = thinking_suppression_tiers(Provider::Openai, "claude-3-7-sonnet");
        assert_eq!(claude, vec![None]);

        let gemini_high = request_effort_tiers(
            Provider::Gemini,
            "gemini-2.5-pro",
            false,
            false,
            Some("high"),
        );
        assert_eq!(
            gemini_high[0],
            Some(json!({"generationConfig": {"thinkingConfig": {"thinkingBudget": 12288}}}))
        );
        assert_eq!(gemini_high[1], None);

        let anthropic_med = request_effort_tiers(
            Provider::Anthropic,
            "claude-sonnet-4",
            false,
            false,
            Some("medium"),
        );
        assert_eq!(
            anthropic_med[0],
            Some(json!({"thinking": {"type": "enabled", "budget_tokens": 6144}}))
        );

        let fast_override =
            request_effort_tiers(Provider::Openai, "gpt-5.2", false, true, Some("high"));
        assert_eq!(fast_override[0], Some(json!({"reasoning_effort": "none"})));
    }
}
