//! Which saved connection each kind of work uses: chat, background text, translation.

use super::*;

/// Model ids are sent in requests and process arguments; keep them short and printable.
pub(crate) fn valid_model(model: &str) -> bool {
    !model.trim().is_empty() && model.len() <= 256 && !model.chars().any(char::is_control)
}
/// The connection for one-shot text features such as selection translation. A
/// ChatGPT sign-in only drives the Agent, so these use another saved connection,
/// the official model first.
pub(crate) fn text_connection(data: &Value) -> Result<Value, String> {
    let model = &data["settings"]["model"];
    if model["provider"] != "chatgpt" {
        return Ok(model.clone());
    }
    data["settings"]["modelProfiles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["provider"] != "chatgpt" && p["model"].as_str().is_some_and(valid_model))
        .min_by_key(|p| p["serviceId"] != "capsio")
        .map(|p| {
            let mut value = p.clone();
            if let Some(fields) = value.as_object_mut() {
                fields.remove("id");
                fields.remove("name");
            }
            value
        })
        .ok_or_else(|| {
            "ChatGPT 账号只用于 AI 助手。翻译和推荐要用 Capsio 官方模型：请先登录账号，或在模型设置里再添加一个模型。"
                .into()
        })
}

/// The official model work falls back on when a ChatGPT-only sign-in has no other
/// text model configured: quick, cheap and open to every plan.
pub(crate) const TRANSLATION_MODEL: &str = "deepseek-flash";

/// An explicitly configured independent translation model, when present and usable
/// for HTTP text requests (ChatGPT sign-in only drives the Agent engine).
pub(crate) fn configured_translation_model(data: &Value) -> Option<Value> {
    let model = data["settings"].get("translationModel")?;
    if !model.is_object()
        || model["provider"] == "chatgpt"
        || !model["model"].as_str().is_some_and(valid_model)
    {
        return None;
    }
    Some(model.clone())
}

/// The connection the app's own model work runs on. `account` is the official service's
/// address once the user has signed in. Every plan follows the configured text connection,
/// falling back to the official model only when no text model is available (a ChatGPT
/// sign-in alone).
pub(crate) fn work_connection(data: &Value, account: Option<&str>) -> Result<Value, String> {
    let official = |endpoint: &str| json!({"provider":"openai","serviceId":"capsio","endpoint":endpoint,"model":TRANSLATION_MODEL});
    match account {
        Some(endpoint) => Ok(text_connection(data).unwrap_or_else(|_| official(endpoint))),
        None => text_connection(data),
    }
}

/// The connection translation uses for every user regardless of plan: the independently
/// configured translation model if set, otherwise the configured default AI model.
pub(crate) fn translation_connection(
    state: &crate::AppState,
    data: &Value,
) -> Result<Value, String> {
    if let Some(model) = configured_translation_model(data) {
        return Ok(model);
    }
    work_connection(data, signed_in(state).as_deref())
}

/// The official service's address, when the user is signed in to it.
pub(crate) fn signed_in(state: &crate::AppState) -> Option<String> {
    crate::collaboration::device(state)
        .ok()
        .filter(|device| device.authenticated)
        .map(|device| device.endpoint)
}
pub(super) fn text_model(value: &Value, provider: Provider) -> bool {
    if matches!(provider, Provider::Gemini) {
        return value["supportedGenerationMethods"]
            .as_array()
            .is_some_and(|methods| methods.iter().any(|m| m == "generateContent"));
    }
    for path in [
        "/architecture/output_modalities",
        "/output_modalities",
        "/inference_metadata/response_modality",
    ] {
        if let Some(modalities) = value.pointer(path).and_then(Value::as_array) {
            return modalities
                .iter()
                .any(|m| m.as_str().is_some_and(|s| s.eq_ignore_ascii_case("text")));
        }
    }
    // No reliable capability metadata: let the selected model's chat probe decide.
    true
}
