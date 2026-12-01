//! Translate Capsio's model settings into the engine's configuration.
//!
//! Two decisions are load-bearing here:
//!
//! 1. The API key never reaches disk. The provider declares `env_key`, and the
//!    secret travels in the spawned process's environment instead.
//! 2. Only OpenAI-Responses-compatible protocols can drive the engine. Anthropic
//!    and Gemini speak different wire formats, so they are refused with a reason
//!    rather than written out and left to fail at request time.

/// Environment variable the engine reads the API key from.
pub const KEY_ENV: &str = "CAPSIO_AGENT_KEY";

/// Provider id passed in per-process configuration overrides.
const PROVIDER_ID: &str = "capsio";

/// Signed in with a ChatGPT plan instead of an API key (account.rs). The engine's
/// built-in OpenAI provider then talks to ChatGPT with that sign-in.
pub const CHATGPT: &str = "chatgpt";

/// The provider a thread starts with.
pub fn provider_id(connection: &Connection<'_>) -> &'static str {
    if connection.provider == CHATGPT {
        "openai"
    } else {
        PROVIDER_ID
    }
}

pub struct Connection<'a> {
    pub endpoint: &'a str,
    pub model: &'a str,
    pub provider: &'a str,
    pub api_key: Option<&'a str>,
}

/// TOML basic strings accept the same escapes as JSON for the characters that
/// can appear in a URL or model name.
fn quoted(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04X}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A server name usable as a bare TOML key.
fn mcp_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 40
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}

/// `-c` overrides adding the MCP servers turned on in Settings, the tools the
/// Agent gets beyond Capsio's own: a command it starts (with arguments and
/// environment) or a server it reaches by URL.
pub fn mcp_arguments(servers: &serde_json::Value) -> Vec<String> {
    let mut args = Vec::new();
    for server in servers.as_array().into_iter().flatten() {
        let name = server["name"].as_str().unwrap_or_default();
        if server["enabled"] == false || !mcp_name(name) {
            continue;
        }
        let key = format!("mcp_servers.{name}");
        let text = |field: &str| {
            server[field]
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty())
        };
        let mut values = Vec::new();
        if let Some(url) = text("url") {
            values.push(format!("{key}.url={}", quoted(url)));
        } else if let Some(command) = text("command") {
            values.push(format!("{key}.command={}", quoted(command)));
            let list: Vec<String> = server["args"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|arg| arg.as_str().map(quoted))
                .collect();
            values.push(format!("{key}.args=[{}]", list.join(",")));
            let env: Vec<String> = server["env"]
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(name, _)| mcp_name(name))
                .filter_map(|(name, value)| value.as_str().map(|v| format!("{name}={}", quoted(v))))
                .collect();
            if !env.is_empty() {
                values.push(format!("{key}.env={{{}}}", env.join(",")));
            }
        } else {
            continue;
        }
        for value in values {
            args.extend(["-c".to_string(), value]);
        }
    }
    args
}

fn check_model(model: &str) -> Result<(), String> {
    if model.trim().is_empty() {
        return Err("请先选择模型。".into());
    }
    if !crate::ai::valid_model(model) {
        return Err("模型名称无效。".into());
    }
    Ok(())
}

/// Check the connection with the same rules as model chat and return the
/// Responses base URL the engine will use.
pub fn prepare(connection: &Connection<'_>) -> Result<reqwest::Url, String> {
    match connection.provider {
        // Both expose an OpenAI-shaped surface; anything else would need a
        // translating proxy that this project does not ship.
        "openai" | "ollama" => {}
        CHATGPT => {
            check_model(connection.model)?;
            return reqwest::Url::parse("https://chatgpt.com/backend-api/codex")
                .map_err(|e| e.to_string());
        }
        "anthropic" | "gemini" => {
            return Err(
                "内置 Agent 引擎使用 OpenAI Responses 协议，暂不支持该服务商的原始协议。请选择 OpenAI 兼容的服务商。"
                    .into(),
            )
        }
        _ => return Err("未知的模型服务协议。".into()),
    }
    check_model(connection.model)?;
    crate::ai::responses_base(connection.endpoint, connection.provider, connection.api_key)
}

/// Per-process overrides prevent parallel conversations from rewriting a shared
/// config.toml. Sandbox setup remains the only writer of the shared home config.
pub fn arguments(connection: &Connection<'_>) -> Result<Vec<String>, String> {
    let endpoint = prepare(connection)?;
    let endpoint = endpoint.as_str().trim_end_matches('/');
    let mut args = vec!["app-server".into(), "--listen".into(), "stdio://".into()];
    let mut values = vec![
        // Conversation history is the memory boundary. Do not synthesize or
        // import cross-thread memory in a CODEX_HOME shared by several projects.
        "features.memories=false".to_string(),
        "features.external_agent_memory_import=false".to_string(),
        // A conversation can hold a goal: the engine keeps taking turns toward it while
        // the thread is idle, within its token budget (Codex /goal).
        "features.goals=true".to_string(),
        format!("model={}", quoted(connection.model.trim())),
        format!("model_provider={}", quoted(provider_id(connection))),
    ];
    if connection.provider == CHATGPT {
        values.extend(super::account::OVERRIDES.map(String::from));
    } else {
        values.extend(provider_overrides(endpoint));
    }
    for value in values {
        args.extend(["-c".into(), value]);
    }
    if cfg!(windows) {
        args.extend([
            "-c".into(),
            super::execution::WINDOWS_SANDBOX_OVERRIDE.into(),
        ]);
    }
    Ok(args)
}

fn provider_overrides(endpoint: &str) -> [String; 5] {
    [
        format!("model_providers.{PROVIDER_ID}.name=\"Capsio\""),
        format!(
            "model_providers.{PROVIDER_ID}.base_url={}",
            quoted(endpoint)
        ),
        format!("model_providers.{PROVIDER_ID}.wire_api=\"responses\""),
        format!("model_providers.{PROVIDER_ID}.requires_openai_auth=false"),
        // Always override a possible env_key left by older Capsio versions.
        format!("model_providers.{PROVIDER_ID}.env_key={}", quoted(KEY_ENV)),
    ]
}

/// Environment entries the engine process needs.
pub fn environment(connection: &Connection<'_>) -> Vec<(String, String)> {
    if connection.provider == CHATGPT {
        return crate::platform::network::environment(true);
    }
    let key = connection
        .api_key
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .unwrap_or("local-no-key");
    let mut set = vec![(KEY_ENV.to_string(), key.to_string())];
    set.extend(crate::platform::network::environment(false));
    set
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_servers_become_engine_overrides() {
        let servers = serde_json::json!([
            {"name":"files","command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","C:\\data"],
             "env":{"TOKEN":"a\"b"},"enabled":true},
            {"name":"zotero","url":"http://127.0.0.1:23119/mcp"},
            {"name":"off","command":"x","enabled":false},
            {"name":"bad name","command":"x"},
            {"name":"empty"}
        ]);
        let args = mcp_arguments(&servers);
        let values: Vec<&str> = args
            .iter()
            .enumerate()
            .filter(|(i, _)| i % 2 == 1)
            .map(|(_, v)| v.as_str())
            .collect();
        assert_eq!(
            values,
            [
                "mcp_servers.files.command=\"npx\"",
                "mcp_servers.files.args=[\"-y\",\"@modelcontextprotocol/server-filesystem\",\"C:\\\\data\"]",
                "mcp_servers.files.env={TOKEN=\"a\\\"b\"}",
                "mcp_servers.zotero.url=\"http://127.0.0.1:23119/mcp\"",
            ]
        );
        assert!(args.iter().step_by(2).all(|flag| flag == "-c"));
    }

    fn connection<'a>(
        provider: &'a str,
        endpoint: &'a str,
        key: Option<&'a str>,
    ) -> Connection<'a> {
        Connection {
            endpoint,
            model: "test-model",
            provider,
            api_key: key,
        }
    }

    #[test]
    fn only_openai_shaped_protocols_are_accepted() {
        assert!(prepare(&connection("openai", "https://api.openai.com/v1", None)).is_ok());
        assert!(prepare(&connection("ollama", "http://127.0.0.1:11434", None)).is_ok());
        // A different wire format would fail at request time, so it is refused up front.
        assert!(prepare(&connection(
            "anthropic",
            "https://api.anthropic.com/v1",
            None
        ))
        .is_err());
        assert!(prepare(&connection(
            "gemini",
            "https://generativelanguage.googleapis.com",
            None
        ))
        .is_err());
    }

    #[test]
    fn endpoints_are_constrained_so_a_value_cannot_break_out_of_its_line() {
        assert!(prepare(&connection("openai", "api.openai.com", None)).is_err());
        assert!(prepare(&connection("openai", "https://a b/v1", None)).is_err());
        assert!(prepare(&connection("openai", "", None)).is_err());
    }

    #[test]
    fn a_chatgpt_sign_in_uses_the_built_in_provider_and_no_key() {
        let chatgpt = connection(CHATGPT, "", None);
        assert!(prepare(&chatgpt).is_ok());
        let args = arguments(&chatgpt).unwrap().join(
            "
",
        );
        assert!(args.contains("model_provider=\"openai\""));
        assert!(args.contains("forced_login_method=\"chatgpt\""));
        assert!(!args.contains("model_providers."));
        assert_eq!(provider_id(&chatgpt), "openai");
        assert!(environment(&chatgpt)
            .iter()
            .all(|(name, _)| name != KEY_ENV));
        assert_eq!(provider_id(&connection("openai", "", None)), PROVIDER_ID);
    }

    #[test]
    fn quoted_values_escape_toml_metacharacters() {
        assert_eq!(quoted(r#"a"b\c"#), r#""a\"b\\c""#);
        assert_eq!(quoted("line\nbreak"), r#""line\nbreak""#);
    }

    #[test]
    fn connections_have_independent_overrides_and_no_keys_in_arguments() {
        let first = connection("openai", "https://first.example/v1", Some("secret-first"));
        let second = connection("ollama", "http://localhost:11434", None);
        let first_args = arguments(&first).unwrap().join("\n");
        let second_args = arguments(&second).unwrap().join("\n");
        assert!(first_args.contains("https://first.example/v1"));
        assert!(!second_args.contains("first.example"));
        assert!(second_args.contains("http://localhost:11434/v1"));
        assert!(!first_args.contains("secret-first"));
        assert_eq!(
            environment(&first),
            vec![(KEY_ENV.into(), "secret-first".into())]
        );
        assert_eq!(
            environment(&second),
            vec![(KEY_ENV.into(), "local-no-key".into())]
        );
    }
}
