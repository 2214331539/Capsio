//! Wire-format translation between OpenAI Responses API and native Anthropic Messages /
//! Google Gemini `streamGenerateContent` APIs for the local Agent bridge.

use serde_json::{json, Value};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BridgeProvider {
    Anthropic,
    Gemini,
}

impl BridgeProvider {
    pub(crate) fn from_str(value: &str) -> Option<Self> {
        match value {
            "anthropic" => Some(Self::Anthropic),
            "gemini" => Some(Self::Gemini),
            _ => None,
        }
    }
}

/// Parses `data:<mime>;base64,<data>` into `(mime, base64_data)`.
fn parse_data_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?.trim();
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    Some((mime.to_string(), data.to_string()))
}

fn extract_text_parts(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| {
            let kind = part["type"].as_str().unwrap_or("");
            if matches!(kind, "text" | "input_text" | "output_text") {
                part["text"].as_str()
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn function_output_text(output: &Value) -> String {
    if let Some(s) = output.as_str() {
        return s.to_string();
    }
    if let Some(arr) = output.as_array() {
        let joined = arr
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if !joined.is_empty() {
            return joined;
        }
    }
    output.to_string()
}

fn parse_json_object(raw: &str) -> Value {
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => Value::Object(map),
        _ => json!({}),
    }
}

fn anthropic_thinking_budget(effort: &str) -> Option<u32> {
    match effort {
        "low" => Some(2048),
        "medium" => Some(6144),
        "high" => Some(12288),
        "xhigh" => Some(20480),
        _ => None,
    }
}

fn gemini_thinking_budget(effort: &str) -> Option<u32> {
    match effort {
        "minimal" | "none" => Some(0),
        "low" => Some(2048),
        "medium" => Some(6144),
        "high" => Some(12288),
        "xhigh" => Some(24576),
        _ => None,
    }
}

fn push_anthropic_block(messages: &mut Vec<Value>, role: &str, block: Value) {
    if let Some(last) = messages.last_mut() {
        if last["role"].as_str() == Some(role) {
            if let Some(arr) = last["content"].as_array_mut() {
                arr.push(block);
                return;
            }
        }
    }
    messages.push(json!({ "role": role, "content": [block] }));
}

/// Converts an OpenAI Responses API request body into an Anthropic Messages API request body.
pub(crate) fn responses_to_anthropic(req: &Value) -> Value {
    let model = req["model"].as_str().unwrap_or_default();
    let mut system_parts: Vec<String> = Vec::new();
    if let Some(inst) = req["instructions"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        system_parts.push(inst.to_string());
    }

    let mut messages: Vec<Value> = Vec::new();
    let input_items: Vec<Value> = if let Some(s) = req["input"].as_str() {
        vec![json!({ "role": "user", "content": s })]
    } else {
        req["input"].as_array().cloned().unwrap_or_default()
    };

    for item in &input_items {
        let item_type = item["type"].as_str().unwrap_or("message");
        match item_type {
            "function_call" => {
                let call_id = item["call_id"]
                    .as_str()
                    .or_else(|| item["id"].as_str())
                    .unwrap_or("call_1");
                let name = item["name"].as_str().unwrap_or_default();
                let args_str = item["arguments"].as_str().unwrap_or("{}");
                let input_obj = parse_json_object(args_str);
                push_anthropic_block(
                    &mut messages,
                    "assistant",
                    json!({
                        "type": "tool_use",
                        "id": call_id,
                        "name": name,
                        "input": input_obj,
                    }),
                );
            }
            "function_call_output" => {
                let call_id = item["call_id"].as_str().unwrap_or("call_1");
                let content = function_output_text(&item["output"]);
                push_anthropic_block(
                    &mut messages,
                    "user",
                    json!({
                        "type": "tool_result",
                        "tool_use_id": call_id,
                        "content": content,
                    }),
                );
            }
            "reasoning" => {}
            _ => {
                let role = item["role"].as_str().unwrap_or("user");
                if matches!(role, "system" | "developer") {
                    let text = extract_text_parts(&item["content"]);
                    if !text.trim().is_empty() {
                        system_parts.push(text);
                    }
                    continue;
                }
                let mapped_role = if role == "assistant" {
                    "assistant"
                } else {
                    "user"
                };
                if let Some(text) = item["content"].as_str() {
                    if !text.is_empty() {
                        push_anthropic_block(
                            &mut messages,
                            mapped_role,
                            json!({ "type": "text", "text": text }),
                        );
                    }
                } else if let Some(parts) = item["content"].as_array() {
                    for part in parts {
                        match part["type"].as_str() {
                            Some("text" | "input_text" | "output_text") => {
                                if let Some(text) = part["text"].as_str().filter(|t| !t.is_empty())
                                {
                                    push_anthropic_block(
                                        &mut messages,
                                        mapped_role,
                                        json!({ "type": "text", "text": text }),
                                    );
                                }
                            }
                            Some("input_image" | "image") => {
                                let url = part["image_url"]
                                    .as_str()
                                    .or_else(|| part["url"].as_str())
                                    .unwrap_or_default();
                                if let Some((mime, data)) = parse_data_url(url) {
                                    push_anthropic_block(
                                        &mut messages,
                                        mapped_role,
                                        json!({
                                            "type": "image",
                                            "source": {
                                                "type": "base64",
                                                "media_type": mime,
                                                "data": data,
                                            }
                                        }),
                                    );
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    if messages.is_empty() {
        messages.push(json!({ "role": "user", "content": [{ "type": "text", "text": "Hello" }] }));
    }

    let tools: Vec<Value> = req["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tool| tool["type"].as_str() == Some("function"))
        .filter_map(|tool| {
            let name = tool["name"].as_str()?.trim();
            if name.is_empty() {
                return None;
            }
            let schema = if tool["parameters"].is_object() {
                tool["parameters"].clone()
            } else {
                json!({ "type": "object", "properties": {} })
            };
            Some(json!({
                "name": name,
                "description": tool["description"].as_str().unwrap_or(""),
                "input_schema": schema,
            }))
        })
        .collect();

    let mut max_tokens = req["max_output_tokens"]
        .as_u64()
        .or_else(|| req["max_tokens"].as_u64())
        .unwrap_or(8192)
        .clamp(256, 64000) as u32;

    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "messages": messages,
        "stream": true,
    });
    if !system_parts.is_empty() {
        body["system"] = json!(system_parts.join("\n\n"));
    }

    let mut forced_tool = false;
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
        if let Some(choice) = req.get("tool_choice") {
            match choice.as_str() {
                Some("none") => body["tool_choice"] = json!({ "type": "none" }),
                Some("auto") => body["tool_choice"] = json!({ "type": "auto" }),
                Some("required") => {
                    forced_tool = true;
                    body["tool_choice"] = json!({ "type": "any" });
                }
                None if choice.is_object() => {
                    if let Some(name) = choice["name"].as_str() {
                        forced_tool = true;
                        body["tool_choice"] = json!({ "type": "tool", "name": name });
                    }
                }
                _ => {}
            }
        }
    }

    if !forced_tool {
        if let Some(effort) = req["reasoning"]["effort"].as_str() {
            if let Some(budget) = anthropic_thinking_budget(&effort.to_ascii_lowercase()) {
                if max_tokens <= budget {
                    max_tokens = (budget + 4096).min(64000);
                    body["max_tokens"] = json!(max_tokens);
                }
                body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
            }
        }
    }

    body
}

/// Strips JSON Schema fields that Gemini rejects in `functionDeclarations.parameters`.
fn clean_gemini_schema(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "additionalProperties" | "$schema" | "strict" | "default" | "const" | "title"
                ) {
                    continue;
                }
                if k == "type" {
                    if let Some(arr) = v.as_array() {
                        if let Some(first_non_null) =
                            arr.iter().filter_map(Value::as_str).find(|s| *s != "null")
                        {
                            out.insert(k.clone(), json!(first_non_null));
                            continue;
                        }
                    }
                }
                out.insert(k.clone(), clean_gemini_schema(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(clean_gemini_schema).collect()),
        other => other.clone(),
    }
}

fn push_gemini_part(contents: &mut Vec<Value>, role: &str, part: Value) {
    if let Some(last) = contents.last_mut() {
        if last["role"].as_str() == Some(role) {
            if let Some(parts) = last["parts"].as_array_mut() {
                parts.push(part);
                return;
            }
        }
    }
    contents.push(json!({ "role": role, "parts": [part] }));
}

/// Converts an OpenAI Responses API request body into a Gemini `streamGenerateContent` request body.
pub(crate) fn responses_to_gemini(req: &Value) -> Value {
    let model = req["model"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut system_parts: Vec<String> = Vec::new();
    if let Some(inst) = req["instructions"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        system_parts.push(inst.to_string());
    }

    let mut contents: Vec<Value> = Vec::new();
    let mut call_names: HashMap<String, String> = HashMap::new();
    let input_items: Vec<Value> = if let Some(s) = req["input"].as_str() {
        vec![json!({ "role": "user", "content": s })]
    } else {
        req["input"].as_array().cloned().unwrap_or_default()
    };

    for item in &input_items {
        let item_type = item["type"].as_str().unwrap_or("message");
        match item_type {
            "function_call" => {
                let call_id = item["call_id"]
                    .as_str()
                    .or_else(|| item["id"].as_str())
                    .unwrap_or("call_1");
                let name = item["name"].as_str().unwrap_or("tool").to_string();
                call_names.insert(call_id.to_string(), name.clone());
                let args = parse_json_object(item["arguments"].as_str().unwrap_or("{}"));
                push_gemini_part(
                    &mut contents,
                    "model",
                    json!({ "functionCall": { "name": name, "args": args } }),
                );
            }
            "function_call_output" => {
                let call_id = item["call_id"].as_str().unwrap_or("call_1");
                let name = call_names
                    .get(call_id)
                    .cloned()
                    .unwrap_or_else(|| "tool".to_string());
                let output = function_output_text(&item["output"]);
                push_gemini_part(
                    &mut contents,
                    "user",
                    json!({
                        "functionResponse": {
                            "name": name,
                            "response": { "result": output }
                        }
                    }),
                );
            }
            "reasoning" => {}
            _ => {
                let role = item["role"].as_str().unwrap_or("user");
                if matches!(role, "system" | "developer") {
                    let text = extract_text_parts(&item["content"]);
                    if !text.trim().is_empty() {
                        system_parts.push(text);
                    }
                    continue;
                }
                let mapped_role = if role == "assistant" { "model" } else { "user" };
                if let Some(text) = item["content"].as_str() {
                    if !text.is_empty() {
                        push_gemini_part(&mut contents, mapped_role, json!({ "text": text }));
                    }
                } else if let Some(parts) = item["content"].as_array() {
                    for part in parts {
                        match part["type"].as_str() {
                            Some("text" | "input_text" | "output_text") => {
                                if let Some(text) = part["text"].as_str().filter(|t| !t.is_empty())
                                {
                                    push_gemini_part(
                                        &mut contents,
                                        mapped_role,
                                        json!({ "text": text }),
                                    );
                                }
                            }
                            Some("input_image" | "image") => {
                                let url = part["image_url"]
                                    .as_str()
                                    .or_else(|| part["url"].as_str())
                                    .unwrap_or_default();
                                if let Some((mime, data)) = parse_data_url(url) {
                                    push_gemini_part(
                                        &mut contents,
                                        mapped_role,
                                        json!({
                                            "inlineData": { "mimeType": mime, "data": data }
                                        }),
                                    );
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    if contents.is_empty() {
        contents.push(json!({ "role": "user", "parts": [{ "text": "Hello" }] }));
    }

    let declarations: Vec<Value> = req["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tool| tool["type"].as_str() == Some("function"))
        .filter_map(|tool| {
            let name = tool["name"].as_str()?.trim();
            if name.is_empty() {
                return None;
            }
            let mut decl = json!({
                "name": name,
                "description": tool["description"].as_str().unwrap_or(""),
            });
            if tool["parameters"].is_object() {
                decl["parameters"] = clean_gemini_schema(&tool["parameters"]);
            }
            Some(decl)
        })
        .collect();

    let mut gen_config = serde_json::Map::new();
    if let Some(max_out) = req["max_output_tokens"]
        .as_u64()
        .or_else(|| req["max_tokens"].as_u64())
    {
        gen_config.insert("maxOutputTokens".into(), json!(max_out.clamp(256, 65536)));
    }
    if model.starts_with("gemini-2.5") || model.starts_with("gemini-3") {
        if let Some(effort) = req["reasoning"]["effort"].as_str() {
            if let Some(budget) = gemini_thinking_budget(&effort.to_ascii_lowercase()) {
                gen_config.insert("thinkingConfig".into(), json!({ "thinkingBudget": budget }));
            }
        }
    }

    let mut body = json!({ "contents": contents });
    if !system_parts.is_empty() {
        body["systemInstruction"] = json!({
            "parts": [{ "text": system_parts.join("\n\n") }]
        });
    }
    if !gen_config.is_empty() {
        body["generationConfig"] = Value::Object(gen_config);
    }
    if !declarations.is_empty() {
        body["tools"] = json!([{ "functionDeclarations": declarations }]);
        if let Some(choice) = req.get("tool_choice") {
            match choice.as_str() {
                Some("none") => {
                    body["toolConfig"] = json!({ "functionCallingConfig": { "mode": "NONE" } });
                }
                Some("auto") => {
                    body["toolConfig"] = json!({ "functionCallingConfig": { "mode": "AUTO" } });
                }
                Some("required") => {
                    body["toolConfig"] = json!({ "functionCallingConfig": { "mode": "ANY" } });
                }
                None if choice.is_object() => {
                    if let Some(name) = choice["name"].as_str() {
                        body["toolConfig"] = json!({
                            "functionCallingConfig": {
                                "mode": "ANY",
                                "allowedFunctionNames": [name]
                            }
                        });
                    }
                }
                _ => {}
            }
        }
    }
    body
}

/// Formats one SSE event frame for OpenAI Responses streaming.
pub(crate) fn sse_frame(event: &str, data: &Value) -> String {
    format!("event: {event}\ndata: {data}\n\n")
}

/// Stateful accumulator converting streaming upstream events into OpenAI Responses SSE frames.
pub(crate) struct ResponsesEmitter {
    pub(crate) response_id: String,
    pub(crate) model: String,
    next_output_index: usize,
    active_message: Option<(usize, String, String)>,
    active_tool: Option<(usize, String, String, String, String)>,
    output_items: Vec<Value>,
    pub(crate) input_tokens: u64,
    pub(crate) output_tokens: u64,
}

impl ResponsesEmitter {
    pub(crate) fn new(model: String) -> Self {
        Self {
            response_id: format!("resp_{}", Uuid::new_v4().simple()),
            model,
            next_output_index: 0,
            active_message: None,
            active_tool: None,
            output_items: Vec::new(),
            input_tokens: 0,
            output_tokens: 0,
        }
    }

    pub(crate) fn created_frame(&self) -> String {
        sse_frame(
            "response.created",
            &json!({
                "type": "response.created",
                "response": {
                    "id": self.response_id,
                    "object": "response",
                    "status": "in_progress",
                    "model": self.model,
                    "output": []
                }
            }),
        )
    }

    pub(crate) fn push_text_delta(&mut self, delta: &str) -> Vec<String> {
        if delta.is_empty() {
            return Vec::new();
        }
        let mut frames = self.close_tool();
        if self.active_message.is_none() {
            let idx = self.next_output_index;
            self.next_output_index += 1;
            let item_id = format!("msg_{}", Uuid::new_v4().simple());
            frames.push(sse_frame(
                "response.output_item.added",
                &json!({
                    "type": "response.output_item.added",
                    "output_index": idx,
                    "item": {
                        "type": "message",
                        "id": item_id,
                        "role": "assistant",
                        "status": "in_progress",
                        "content": []
                    }
                }),
            ));
            frames.push(sse_frame(
                "response.content_part.added",
                &json!({
                    "type": "response.content_part.added",
                    "item_id": item_id,
                    "output_index": idx,
                    "content_index": 0,
                    "part": { "type": "output_text", "text": "", "annotations": [] }
                }),
            ));
            self.active_message = Some((idx, item_id, String::new()));
        }
        if let Some((idx, item_id, text)) = self.active_message.as_mut() {
            text.push_str(delta);
            frames.push(sse_frame(
                "response.output_text.delta",
                &json!({
                    "type": "response.output_text.delta",
                    "item_id": item_id,
                    "output_index": *idx,
                    "content_index": 0,
                    "delta": delta
                }),
            ));
        }
        frames
    }

    pub(crate) fn start_tool(&mut self, call_id: String, name: String) -> Vec<String> {
        let mut frames = self.close_message();
        frames.extend(self.close_tool());
        let idx = self.next_output_index;
        self.next_output_index += 1;
        let item_id = format!("fc_{}", Uuid::new_v4().simple());
        frames.push(sse_frame(
            "response.output_item.added",
            &json!({
                "type": "response.output_item.added",
                "output_index": idx,
                "item": {
                    "type": "function_call",
                    "id": item_id,
                    "call_id": call_id,
                    "name": name,
                    "arguments": "",
                    "status": "in_progress"
                }
            }),
        ));
        self.active_tool = Some((idx, item_id, call_id, name, String::new()));
        frames
    }

    pub(crate) fn push_tool_args_delta(&mut self, delta: &str) -> Vec<String> {
        if delta.is_empty() {
            return Vec::new();
        }
        if let Some((idx, item_id, _, _, args)) = self.active_tool.as_mut() {
            args.push_str(delta);
            return vec![sse_frame(
                "response.function_call_arguments.delta",
                &json!({
                    "type": "response.function_call_arguments.delta",
                    "item_id": item_id,
                    "output_index": *idx,
                    "delta": delta
                }),
            )];
        }
        Vec::new()
    }

    pub(crate) fn emit_complete_tool_call(&mut self, name: String, args: &Value) -> Vec<String> {
        let call_id = format!("call_{}", Uuid::new_v4().simple());
        let args_str = serde_json::to_string(args).unwrap_or_else(|_| "{}".into());
        let mut frames = self.start_tool(call_id, name);
        frames.extend(self.push_tool_args_delta(&args_str));
        frames.extend(self.close_tool());
        frames
    }

    pub(crate) fn close_message(&mut self) -> Vec<String> {
        let Some((idx, item_id, text)) = self.active_message.take() else {
            return Vec::new();
        };
        let item = json!({
            "type": "message",
            "id": item_id,
            "role": "assistant",
            "status": "completed",
            "content": [{ "type": "output_text", "text": text, "annotations": [] }]
        });
        self.output_items.push(item.clone());
        vec![
            sse_frame(
                "response.output_text.done",
                &json!({
                    "type": "response.output_text.done",
                    "item_id": item_id,
                    "output_index": idx,
                    "content_index": 0,
                    "text": text
                }),
            ),
            sse_frame(
                "response.content_part.done",
                &json!({
                    "type": "response.content_part.done",
                    "item_id": item_id,
                    "output_index": idx,
                    "content_index": 0,
                    "part": { "type": "output_text", "text": text, "annotations": [] }
                }),
            ),
            sse_frame(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "output_index": idx,
                    "item": item
                }),
            ),
        ]
    }

    pub(crate) fn close_tool(&mut self) -> Vec<String> {
        let Some((idx, item_id, call_id, name, raw_args)) = self.active_tool.take() else {
            return Vec::new();
        };
        let arguments = if raw_args.trim().is_empty() {
            "{}".to_string()
        } else {
            raw_args
        };
        let item = json!({
            "type": "function_call",
            "id": item_id,
            "call_id": call_id,
            "name": name,
            "arguments": arguments,
            "status": "completed"
        });
        self.output_items.push(item.clone());
        vec![
            sse_frame(
                "response.function_call_arguments.done",
                &json!({
                    "type": "response.function_call_arguments.done",
                    "item_id": item_id,
                    "output_index": idx,
                    "arguments": arguments
                }),
            ),
            sse_frame(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "output_index": idx,
                    "item": item
                }),
            ),
        ]
    }

    pub(crate) fn finish(&mut self) -> Vec<String> {
        let mut frames = self.close_message();
        frames.extend(self.close_tool());
        let total = self.input_tokens + self.output_tokens;
        frames.push(sse_frame(
            "response.completed",
            &json!({
                "type": "response.completed",
                "response": {
                    "id": self.response_id,
                    "object": "response",
                    "status": "completed",
                    "model": self.model,
                    "output": self.output_items,
                    "usage": {
                        "input_tokens": self.input_tokens,
                        "output_tokens": self.output_tokens,
                        "total_tokens": total
                    }
                }
            }),
        ));
        frames
    }
}
