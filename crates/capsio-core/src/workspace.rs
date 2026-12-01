use serde_json::{json, Value};
use std::collections::HashSet;

pub const MAX_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_ITEMS: usize = 50_000;
pub const MAX_REVISION: u64 = 9_007_199_254_740_991;

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn empty() -> Value {
    json!({"schema":3,"revision":0,"updatedAt":now(),"teams":[],"projects":[],"papers":[],
        "records":[],"experiments":[],"runs":[],"tasks":[],"sessions":[],"subscriptions":[],"trash":[],
        "recent":[],"activity":[],"settings":{"theme":"system","name":"",
        "model":{"endpoint":"http://127.0.0.1:11434","model":""}},
        "navigation":{"tabs":["home"],"active":"home","expanded":[],"panel":null}})
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn color_valid(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 7 && s.starts_with('#') && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    })
}

fn array<'a>(data: &'a Value, key: &str) -> Result<&'a Vec<Value>, String> {
    data[key]
        .as_array()
        .filter(|a| a.len() <= MAX_ITEMS)
        .ok_or_else(|| format!("工作区中的 {key} 数据不完整或过多。"))
}

fn strings(items: &[Value], fields: &[&str]) -> Result<(), String> {
    for item in items {
        for field in fields {
            if !item[*field].is_string() {
                return Err(format!("工作区包含无效的文本字段：{field}"));
            }
        }
    }
    Ok(())
}

fn model_connection(value: &Value) -> Result<(), String> {
    if !value.is_object()
        || !value["endpoint"].as_str().is_some_and(|s| s.len() <= 4096)
        || !value["model"].as_str().is_some_and(|s| s.len() <= 256)
        || !matches!(
            value["provider"].as_str(),
            Some("ollama" | "openai" | "anthropic" | "gemini" | "chatgpt")
        )
        || value.get("apiKey").is_some()
        || value.get("api_key").is_some()
    {
        return Err("模型连接配置无效，密钥只能保存在本机凭据文件。".into());
    }
    if let Some(catalog) = value.get("modelCatalog") {
        if !catalog.as_array().is_some_and(|a| {
            a.len() <= 5000 && a.iter().all(|m| m.as_str().is_some_and(|s| s.len() <= 256))
        }) {
            return Err("模型列表格式无效。".into());
        }
    }
    if let Some(check) = value.get("verification") {
        if !check.is_object()
            || !check["model"].is_string()
            || !check["checkedAt"].is_string()
            || !check["chat"].is_boolean()
            || !check["agent"].is_boolean()
        {
            return Err("模型验证记录格式无效。".into());
        }
    }
    Ok(())
}

fn validate_web_sources(data: &Value) -> Result<(), String> {
    let Some(sources) = data.get("webSources") else {
        return Ok(());
    };
    let fail = || "个人信息源数据无效，请检查导入文件。".to_string();
    let groups = sources["groups"]
        .as_array()
        .filter(|a| a.len() <= 100)
        .ok_or_else(fail)?;
    let items = sources["items"]
        .as_array()
        .filter(|a| a.len() <= 2000)
        .ok_or_else(fail)?;
    let text = |v: &Value, max: usize| {
        v.as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= max)
    };
    let order = |v: &Value| v.as_u64().is_some_and(|n| n <= MAX_REVISION);
    let mut ids = HashSet::new();
    for group in groups {
        let id = group["id"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(fail)?;
        if !ids.insert(id) || !text(&group["name"], 200) || !order(&group["order"]) {
            return Err(fail());
        }
    }
    let mut item_ids = HashSet::new();
    let mut urls = HashSet::new();
    for item in items {
        let id = item["id"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(fail)?;
        let url = item["url"].as_str().ok_or_else(fail)?;
        let address = url
            .strip_prefix("https://")
            .or_else(|| url.strip_prefix("http://"))
            .ok_or_else(fail)?;
        let authority = address.split(['/', '?', '#']).next().unwrap_or("");
        if !item_ids.insert(id)
            || !urls.insert(url)
            || !text(&item["title"], 200)
            || url.len() > 8192
            || authority.is_empty()
            || authority.contains('@')
            || url.chars().any(|c| c.is_control() || c.is_whitespace())
            || !order(&item["order"])
            || !text(&item["createdAt"], 100)
            || !text(&item["updatedAt"], 100)
            || item
                .get("groupId")
                .is_some_and(|g| !g.as_str().is_some_and(|g| ids.contains(g)))
        {
            return Err(fail());
        }
    }
    Ok(())
}

/// Before the rename the official model service was "scientify" and the shared
/// team "scientify-collaboration".
fn adopt_renamed_ids(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            if fields.get("serviceId").is_some_and(|id| id == "scientify") {
                fields.insert("serviceId".into(), Value::from("capsio"));
            }
            fields.values_mut().for_each(adopt_renamed_ids);
        }
        Value::Array(items) => items.iter_mut().for_each(adopt_renamed_ids),
        Value::String(text) if text == "scientify-collaboration" => {
            *text = "capsio-collaboration".into();
        }
        _ => {}
    }
}

/// Normalize schema 3 without discarding fields from features not migrated yet.
pub fn validate(mut data: Value) -> Result<Value, String> {
    if data["schema"] != 3 {
        return Err("这不是受支持的 Capsio 工作区文件。".into());
    }
    if !data.is_object() {
        return Err("工作区格式无效。".into());
    }
    adopt_renamed_ids(&mut data);
    normalize_experiments(&mut data)?;
    validate_web_sources(&data)?;
    for key in [
        "projects",
        "experiments",
        "papers",
        "records",
        "runs",
        "tasks",
        "sessions",
        "subscriptions",
    ] {
        let mut ids = HashSet::new();
        for item in array(&data, key)? {
            let id = item["id"]
                .as_str()
                .filter(|s| valid_id(s))
                .ok_or("记录标识无效。")?;
            if !ids.insert(id) {
                return Err("工作区包含重复的记录标识。".into());
            }
        }
    }
    let project_ids: HashSet<&str> = array(&data, "projects")?
        .iter()
        .filter_map(|p| p["id"].as_str())
        .collect();
    for key in ["experiments", "records", "runs", "tasks", "sessions"] {
        for item in array(&data, key)? {
            if !item["project"].as_str().is_some_and(|id| {
                project_ids.contains(id)
                    || (id == "__inbox__" && matches!(key, "records" | "sessions"))
            }) {
                return Err("部分记录的所属项目不存在。".into());
            }
        }
    }
    let mut default_projects = HashSet::new();
    for experiment in array(&data, "experiments")? {
        if !experiment["name"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 200)
            || !experiment["purpose"].is_string()
            || !experiment["root"].is_string()
            || !matches!(
                experiment["source"].as_str(),
                Some("project" | "existing" | "empty")
            )
            || (experiment["source"] != "project" && experiment["root"].as_str() == Some(""))
            || !experiment["createdAt"].is_string()
            || !experiment["updatedAt"].is_string()
        {
            return Err("实验信息或代码目录无效。".into());
        }
        if experiment["source"] == "project"
            && (experiment["root"] != ""
                || !experiment["project"]
                    .as_str()
                    .is_some_and(|project| default_projects.insert(project)))
        {
            return Err("项目只能有一个继承项目目录的默认实验。".into());
        }
        if let Some(python) = experiment.get("python").filter(|v| !v.is_null()) {
            if !python.is_object()
                || ["executable", "prefix", "version", "manager"]
                    .iter()
                    .any(|field| {
                        !python[*field].as_str().is_some_and(|value| {
                            !value.is_empty() && value.len() <= 4096 && !value.contains('\0')
                        })
                    })
                || !matches!(
                    python["manager"].as_str(),
                    Some("system" | "venv" | "conda")
                )
            {
                return Err("Python 环境绑定无效。".into());
            }
        }
    }
    for paper in array(&data, "papers")? {
        let projects = paper["projects"]
            .as_array()
            .ok_or("文献的项目归属不完整。")?;
        if projects
            .iter()
            .any(|p| !p.as_str().is_some_and(|id| project_ids.contains(id)))
        {
            return Err("文献的项目归属不完整。".into());
        }
        if !paper["tags"]
            .as_array()
            .is_some_and(|tags| tags.iter().all(Value::is_string))
            || !paper["quotes"].as_array().is_some_and(|quotes| {
                quotes.iter().all(|q| {
                    q["text"].is_string()
                        && q["page"].is_i64()
                        && q["id"].as_str().is_some_and(|s| !s.is_empty())
                })
            })
        {
            return Err("文献笔记或摘录格式无效。".into());
        }
    }
    for run in array(&data, "runs")? {
        for metric in run["metrics"].as_array().ok_or("实验指标格式不正确。")? {
            if !metric["name"]
                .as_str()
                .is_some_and(|n| !n.trim().is_empty())
                || !(metric["value"].is_null()
                    || metric["value"].as_f64().is_some_and(f64::is_finite))
            {
                return Err("实验指标包含无效数值。".into());
            }
        }
    }
    for session in array(&data, "sessions")? {
        if !session["context"].is_array() {
            return Err("对话上下文格式无效。".into());
        }
        for message in session["messages"].as_array().ok_or("对话格式无效。")? {
            if !matches!(message["role"].as_str(), Some("user" | "assistant"))
                || !message["text"].is_string()
            {
                return Err("对话内容无效。".into());
            }
        }
    }
    if data.get("teams").is_none_or(Value::is_null) {
        data["teams"] = json!([]);
    }
    let mut team_ids = HashSet::new();
    for team in array(&data, "teams")? {
        let id = team["id"]
            .as_str()
            .filter(|s| valid_id(s) && *s != "personal")
            .ok_or("团队标识无效。")?;
        if !team_ids.insert(id) || !team["name"].as_str().is_some_and(|s| !s.trim().is_empty()) {
            return Err("团队信息无效。".into());
        }
    }
    for p in array(&data, "projects")? {
        if let Some(space) = p.get("space").filter(|s| !s.is_null() && **s != "") {
            if !space
                .as_str()
                .is_some_and(|s| s == "personal" || team_ids.contains(s))
            {
                return Err("项目所属团队不存在。".into());
            }
        }
    }
    let defaults = empty();
    if let Some(map) = defaults.as_object() {
        for (key, value) in map {
            if data.get(key).is_none() {
                data[key] = value.clone();
            }
        }
    }
    if !data["revision"].as_u64().is_some_and(|r| r <= MAX_REVISION) {
        return Err("工作区版本信息无效。".into());
    }
    for key in ["trash", "recent", "activity"] {
        if !data[key].is_array() {
            data[key] = json!([]);
        }
    }
    for key in ["settings", "navigation"] {
        if !data[key].is_object() {
            return Err(format!("工作区 {key} 格式无效。"));
        }
        if let Some(map) = defaults[key].as_object() {
            for (field, value) in map {
                if data[key].get(field).is_none() {
                    data[key][field] = value.clone();
                }
            }
        }
    }
    if !data["settings"]["model"].is_object() {
        return Err("模型设置格式无效。".into());
    }
    if let Some(map) = defaults["settings"]["model"].as_object() {
        for (key, value) in map {
            if data["settings"]["model"].get(key).is_none() {
                data["settings"]["model"][key] = value.clone();
            }
        }
    }
    if !data["settings"]["name"].is_string()
        || !data["settings"]["model"]["endpoint"].is_string()
        || !data["settings"]["model"]["model"].is_string()
    {
        return Err("工作区设置格式无效。".into());
    }
    if let Some(profiles) = data["settings"].get("modelProfiles") {
        let profiles = profiles
            .as_array()
            .filter(|a| a.len() <= 100)
            .ok_or("模型连接列表无效或过多。")?;
        let mut ids = HashSet::new();
        for profile in profiles {
            let id = profile["id"]
                .as_str()
                .filter(|s| valid_id(s))
                .ok_or("模型连接标识无效。")?;
            if !ids.insert(id)
                || !profile["name"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 80)
            {
                return Err("模型连接名称无效或标识重复。".into());
            }
            model_connection(profile)?;
        }
    }
    if data["settings"]
        .get("defaultModelProfileId")
        .is_some_and(|v| !v.as_str().is_some_and(valid_id))
    {
        return Err("默认模型连接标识无效。".into());
    }
    if let Some(translation_model) = data["settings"]
        .get("translationModel")
        .filter(|v| !v.is_null())
    {
        model_connection(translation_model)?;
    }
    for chat in array(&data, "sessions")? {
        if let Some(selection) = chat.get("modelSelection") {
            if !selection["profileId"].as_str().is_some_and(valid_id) {
                return Err("会话模型选择无效。".into());
            }
            // A saved snapshot remains valid even after a profile is removed.
            model_connection(&selection["settings"])?;
        }
    }
    if !data["navigation"]["tabs"]
        .as_array()
        .is_some_and(|a| a.iter().all(Value::is_string))
        || !data["navigation"]["expanded"].is_array()
    {
        return Err("工作区导航格式无效。".into());
    }
    for recent in array(&data, "recent")? {
        if !recent["key"].is_string() {
            return Err("最近访问格式无效。".into());
        }
    }
    for entry in array(&data, "trash")? {
        if !matches!(
            entry["collection"].as_str(),
            Some("records" | "papers" | "runs" | "sessions")
        ) || !entry["value"]["id"].as_str().is_some_and(valid_id)
        {
            return Err("回收站数据无效。".into());
        }
    }
    for (key, fields) in [
        ("projects", &["name", "question", "createdAt"][..]),
        (
            "records",
            &["title", "body", "type", "status", "createdAt", "updatedAt"][..],
        ),
        ("papers", &["title", "authors", "note", "status"][..]),
        (
            "runs",
            &[
                "name",
                "protocol",
                "conclusion",
                "config",
                "status",
                "updatedAt",
            ][..],
        ),
        ("tasks", &["title"][..]),
        ("sessions", &["title", "updatedAt"][..]),
        ("subscriptions", &["keyword", "category"][..]),
    ] {
        strings(array(&data, key)?, fields)?;
    }
    if let Some(projects) = data["projects"].as_array_mut() {
        for project in projects {
            if project.get("space").is_none_or(|v| v.is_null() || v == "") {
                project["space"] = json!("personal");
            }
            if project
                .get("color")
                .is_some_and(|v| !v.is_null() && v != "" && !color_valid(v))
            {
                project["color"] = json!("#738c80");
            }
        }
    }
    if let Some(teams) = data["teams"].as_array_mut() {
        for team in teams {
            if !color_valid(&team["color"]) {
                team["color"] = json!("#657b71");
            }
        }
    }
    Ok(data)
}

fn normalize_experiments(data: &mut Value) -> Result<(), String> {
    if data.get("experiments").is_none_or(Value::is_null) {
        data["experiments"] = json!([]);
    }
    array(data, "experiments")?;
    let projects = array(data, "projects")?.clone();
    for project in &projects {
        if project["experimentsInitialized"] == true {
            continue;
        }
        let id = project["id"].as_str().ok_or("项目标识无效。")?;
        let has_project_experiment = data["experiments"]
            .as_array()
            .ok_or("工作区中的 experiments 数据不完整或过多。")?
            .iter()
            .any(|e| e["project"] == id);
        if !has_project_experiment {
            let id_conflict = data["experiments"]
                .as_array()
                .ok_or("工作区中的 experiments 数据不完整或过多。")?
                .iter()
                .any(|e| e["id"] == id);
            if id_conflict {
                return Err("默认实验标识冲突。".into());
            }
            data["experiments"]
                .as_array_mut()
                .ok_or("工作区中的 experiments 数据不完整或过多。")?
                .push(json!({
                "id":id,"project":id,"name":"默认实验","purpose":"","root":"","source":"project",
                "createdAt":project["createdAt"],
                "updatedAt":project.get("updatedAt").filter(|v| v.is_string()).unwrap_or(&project["createdAt"]),
                "runConfigurations":project.get("runConfigurations").cloned().unwrap_or(json!([]))
            }));
            for run in data["runs"].as_array_mut().ok_or("运行数据无效。")? {
                if run["project"] == id && run.get("experimentId").is_none_or(Value::is_null) {
                    run["experimentId"] = json!(id);
                }
            }
        }
    }
    if let Some(projects) = data["projects"].as_array_mut() {
        for project in projects {
            project["experimentsInitialized"] = json!(true);
        }
    }
    Ok(())
}

pub fn parse(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() as u64 > MAX_BYTES {
        return Err("工作区超过 64 MiB。".into());
    }
    validate(serde_json::from_slice(bytes).map_err(|e| format!("工作区 JSON 无法读取：{e}"))?)
}
