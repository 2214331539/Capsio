//! Background one-shot model access (full-text translation, paper recommendations, official fallback).

use super::*;

/// The model background features call (full-text translation, recommendations): the one for
/// one-shot text features, with its key.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TextModel {
    pub provider: String,
    pub endpoint: String,
    pub model: String,
    pub api_key: String,
    /// The official model, whose key is a token from the collaboration server.
    pub official: bool,
}

/// Resolves [`TextModel`] from the saved settings (see [`work_connection`]). `stale` is an
/// official-model token the server refused; a fresh one is asked for instead.
pub(crate) fn background_model<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    stale: Option<&str>,
    translating: bool,
) -> Result<TextModel, String> {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let data = state.storage.load()?.ok_or("工作区尚未载入。")?;
    let settings = if translating {
        translation_connection(&state, &data)?
    } else {
        work_connection(&data, signed_in(&state).as_deref())?
    };
    let provider = settings["provider"]
        .as_str()
        .unwrap_or("ollama")
        .to_string();
    let mut endpoint = settings["endpoint"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let model = settings["model"]
        .as_str()
        .filter(|name| valid_model(name))
        .ok_or("没有选择模型。")?
        .to_string();
    let official = settings["serviceId"] == "capsio";
    let api_key = if official {
        endpoint = crate::collaboration::device(&state)?.endpoint;
        tauri::async_runtime::block_on(crate::collaboration::model_token(
            &state,
            stale.is_some(),
            stale,
        ))?
    } else {
        crate::platform::credentials::load_for_model(
            state.storage.directory(),
            &provider,
            &endpoint,
        )?
        .unwrap_or_default()
    };
    Ok(TextModel {
        provider,
        endpoint,
        model,
        api_key,
        official,
    })
}

/// Picks an active, plan-eligible official model from a `/v1/models` response when the saved
/// official model id was retired or removed. Prefers [`TRANSLATION_MODEL`] for translation work,
/// then the server's `defaultModel`, then the first available model.
pub(crate) fn select_official_fallback(
    catalog: &Value,
    exclude: Option<&str>,
    prefer_translation: bool,
) -> Option<String> {
    let entries = catalog["data"].as_array()?;
    let eligible: Vec<&str> = entries
        .iter()
        .filter(|entry| entry["available"].as_bool().unwrap_or(true))
        .filter_map(|entry| entry["id"].as_str())
        .filter(|id| valid_model(id) && Some(*id) != exclude)
        .collect();
    if eligible.is_empty() {
        return None;
    }
    if prefer_translation && eligible.contains(&TRANSLATION_MODEL) {
        return Some(TRANSLATION_MODEL.to_string());
    }
    if let Some(default_id) = catalog["defaultModel"].as_str() {
        if eligible.contains(&default_id) {
            return Some(default_id.to_string());
        }
    }
    eligible.first().map(|id| (*id).to_string())
}

/// Queries the official server's `/v1/models` catalog to find an active replacement model when a
/// saved official model id returns `model_not_found` or `model_not_in_plan`.
pub(crate) async fn resolve_official_fallback(
    endpoint: &str,
    token: &str,
    exclude: Option<&str>,
    prefer_translation: bool,
) -> Result<Option<String>, String> {
    let connection = Connection {
        endpoint: endpoint.to_string(),
        api_key: Some(token.to_string()).filter(|key| !key.is_empty()),
        provider: Provider::Openai,
    };
    let root = base(&connection)?;
    let http = client(&root)?;
    let url = child(&root, "models");
    let call = authorize(http.get(url).timeout(Duration::from_secs(15)), &connection);
    let value = response(call, 2 * 1024 * 1024)
        .await
        .map_err(|err| err.to_string())?;
    Ok(select_official_fallback(
        &value,
        exclude,
        prefer_translation,
    ))
}

/// A background model's answer, and the tokens the request used when the service says
/// (thinking included, which the answer's length does not show).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Answer {
    pub text: String,
    pub tokens: Option<i64>,
}

/// One instruction and one request to a background model. `max_tokens` must leave room for a
/// model that thinks before it answers.
pub(crate) async fn ask(
    model: &TextModel,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> Result<Answer, AppError> {
    let provider: Provider =
        serde_json::from_value(json!(model.provider)).map_err(|_| "模型服务类型无效。")?;
    let request = AIRequest {
        connection: Connection {
            endpoint: model.endpoint.clone(),
            api_key: Some(model.api_key.clone()).filter(|key| !key.is_empty()),
            provider,
        },
        model: model.model.clone(),
        messages: vec![
            Message {
                role: Role::System,
                content: json!(system),
            },
            Message {
                role: Role::User,
                content: json!(user),
            },
        ],
        max_tokens: Some(max_tokens),
        temperature: Some(0.2),
        disable_thinking: true,
        reasoning_effort: None,
        fast: false,
        fallback: None,
    };
    // Work the app does by itself: the official gateway gives it an allowance of its own,
    // so it never takes a slot from a conversation. Other services ignore the header.
    let tiers = thinking_suppression_tiers(provider, &request.model);
    let mut value = None;
    for (idx, patch) in tiers.iter().enumerate() {
        let call = completion_call_with_patch(&request, false, false, patch.as_ref())?
            .header("x-capsio-background", "1");
        let resp = call.send().await.map_err(|e| unanswered(e.is_timeout()))?;
        if resp.status().as_u16() == 400 && patch.is_some() && idx + 1 < tiers.len() {
            continue;
        }
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            return Err(match gateway_refusal(resp).await {
                Some(refusal) => refusal_error(refusal),
                None => status_error(status),
            });
        }
        let mut resp = resp;
        if resp
            .content_length()
            .is_some_and(|size| size > (1024 * 1024) as u64)
        {
            return Err("服务响应超过大小限制。".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|_| "读取服务响应失败或超时，请稍后重试。")?
        {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err("服务响应超过大小限制。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        value = Some(
            serde_json::from_slice::<Value>(&bytes)
                .map_err(|_| "模型服务返回了无法解析的 JSON。")?,
        );
        break;
    }
    let value =
        value.ok_or_else(|| AppError::from("模型没有返回文本回答，请检查模型是否支持对话。"))?;
    let text = output(&value, provider);
    if text.trim().is_empty() {
        return Err("模型没有返回文本回答，请检查模型是否支持对话。".into());
    }
    Ok(Answer {
        text,
        tokens: used_tokens(&value),
    })
}

/// The tokens a completion used, as each protocol reports them.
pub(super) fn used_tokens(value: &Value) -> Option<i64> {
    let usage = &value["usage"];
    let sum = |a: &Value, b: &Value| Some(a.as_i64()? + b.as_i64()?);
    usage["total_tokens"]
        .as_i64()
        .or_else(|| sum(&usage["input_tokens"], &usage["output_tokens"]))
        .or_else(|| sum(&value["prompt_eval_count"], &value["eval_count"]))
        .or_else(|| value["usageMetadata"]["totalTokenCount"].as_i64())
}
