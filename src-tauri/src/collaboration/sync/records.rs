//! The project's records (papers, notes, experiments...) as sync items, and applying remote changes to them.

use super::*;

/// JSON with sorted keys, so equal records hash alike on every device.
pub(super) fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut fields: Vec<_> = map.iter().collect();
            fields.sort_by(|left, right| left.0.cmp(right.0));
            Value::Object(
                fields
                    .into_iter()
                    .map(|(name, value)| (name.clone(), canonical(value)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        other => other.clone(),
    }
}

pub(super) fn record_hash(content: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(canonical(content).to_string().as_bytes())
    )
}

pub(super) fn record_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(super) fn project_meta(project: &Value) -> Value {
    let mut meta = Map::new();
    for field in PROJECT_FIELDS {
        if let Some(value) = project.get(*field).filter(|value| !value.is_null()) {
            meta.insert((*field).into(), value.clone());
        }
    }
    Value::Object(meta)
}

/// The synced view of each project record: project info, notes, the default
/// experiment (other experiments point at folders on one device) and runs.
pub(super) fn local_records(data: &Value, project: &str) -> BTreeMap<String, Item> {
    let mut found = BTreeMap::new();
    let mut add = |domain: Domain, id: &str, content: Value| {
        let hash = record_hash(&content);
        found.insert(key(domain, id), Item::Record { hash, content });
    };
    if let Some(info) = data["projects"]
        .as_array()
        .and_then(|projects| projects.iter().find(|item| item["id"] == project))
    {
        add(Domain::Project, "meta", project_meta(info));
    }
    for domain in [Domain::Record, Domain::Experiment, Domain::Run] {
        let Some(list) = domain.collection() else {
            continue;
        };
        for item in data[list].as_array().into_iter().flatten() {
            let Some(id) = item["id"].as_str().filter(|id| record_id(id)) else {
                continue;
            };
            if item["project"] != project
                || (domain == Domain::Experiment && item["source"] != "project")
            {
                continue;
            }
            let mut content = item.clone();
            if domain == Domain::Experiment {
                if let Some(fields) = content.as_object_mut() {
                    for field in EXPERIMENT_LOCAL {
                        fields.remove(*field);
                    }
                }
            }
            add(domain, id, content);
        }
    }
    found
}

#[derive(Debug)]
pub(super) enum RecordAction {
    Put {
        domain: Domain,
        id: String,
        content: Value,
    },
    Delete {
        domain: Domain,
        id: String,
    },
    /// Keep this device's version of a conflicting note or run under a new id.
    Copy {
        domain: Domain,
        content: Value,
    },
}

pub(super) fn apply_action(
    data: &mut Value,
    project: &str,
    action: &RecordAction,
) -> Result<(), String> {
    match action {
        RecordAction::Put {
            domain: Domain::Project,
            content,
            ..
        } => {
            let target = data["projects"]
                .as_array_mut()
                .and_then(|projects| projects.iter_mut().find(|item| item["id"] == project))
                .ok_or("项目不存在。")?;
            for field in PROJECT_FIELDS {
                match content.get(*field).filter(|value| !value.is_null()) {
                    Some(value) => target[*field] = value.clone(),
                    None if *field != "name" && !PROJECT_FIELDS_ADDED.contains(field) => {
                        if let Some(fields) = target.as_object_mut() {
                            fields.remove(*field);
                        }
                    }
                    None => {}
                }
            }
        }
        RecordAction::Put {
            domain,
            id,
            content,
        } => {
            let list = domain.collection().ok_or("同步类型无效。")?;
            let items = data[list].as_array_mut().ok_or("工作区格式无效。")?;
            let mut next = content.clone();
            next["id"] = json!(id);
            next["project"] = json!(project);
            match items.iter_mut().find(|item| item["id"] == id.as_str()) {
                Some(existing) => {
                    if *domain == Domain::Experiment {
                        for field in EXPERIMENT_LOCAL {
                            if let Some(value) = existing.get(*field) {
                                next[*field] = value.clone();
                            }
                        }
                    }
                    *existing = next;
                }
                None => {
                    if *domain == Domain::Experiment && next.get("root").is_none() {
                        next["root"] = json!("");
                    }
                    items.push(next);
                }
            }
        }
        RecordAction::Delete { domain, id } => {
            // The default experiment belongs to the project and is never removed.
            if *domain == Domain::Project || (*domain == Domain::Experiment && id == project) {
                return Ok(());
            }
            let list = domain.collection().ok_or("同步类型无效。")?;
            if let Some(items) = data[list].as_array_mut() {
                items.retain(|item| !(item["id"] == id.as_str() && item["project"] == project));
            }
        }
        RecordAction::Copy { domain, content } => {
            let list = domain.collection().ok_or("同步类型无效。")?;
            data[list]
                .as_array_mut()
                .ok_or("工作区格式无效。")?
                .push(content.clone());
        }
    }
    Ok(())
}

/// Apply record changes in one workspace save, retrying if the app saved meanwhile.
/// `guards[i]` names the record action `i` changes and the hash the scan saw it with
/// (`None`: there was no such record). A record edited here since then keeps the edit:
/// its actions are skipped and its key returned, so the change is pulled again.
pub(super) fn apply_guarded(
    storage: &Storage,
    project: &str,
    actions: &[RecordAction],
    guards: &[Option<(String, Option<String>)>],
) -> Result<(Value, BTreeSet<String>), String> {
    for _ in 0..3 {
        let data = storage.load()?.ok_or("工作区尚未载入。")?;
        let revision = data["revision"].as_u64().unwrap_or(0);
        let current = local_records(&data, project);
        let edited: BTreeSet<String> = guards
            .iter()
            .flatten()
            .filter(|(item_key, scanned)| {
                current.get(item_key).map(Item::hash) != scanned.as_deref()
            })
            .map(|(item_key, _)| item_key.clone())
            .collect();
        let mut next = data.clone();
        for (index, action) in actions.iter().enumerate() {
            if let Some(Some((item_key, _))) = guards.get(index) {
                if edited.contains(item_key) {
                    continue;
                }
            }
            apply_action(&mut next, project, action)?;
        }
        next["revision"] = json!(revision + 1);
        next["updatedAt"] = json!(capsio_core::workspace::now());
        match storage.save(next, revision) {
            Ok(saved) => return Ok((saved, edited)),
            Err(error) if error.contains("已发生变化") => continue,
            Err(error) => return Err(error),
        }
    }
    Err("工作区正被频繁修改，稍后再同步。".into())
}

pub(super) fn conflict_record(domain: Domain, content: &Value, project: &str) -> Value {
    let mut copy = content.clone();
    copy["id"] = json!(uuid::Uuid::new_v4().to_string());
    copy["project"] = json!(project);
    let label = if domain == Domain::Record {
        "title"
    } else {
        "name"
    };
    let current = copy[label].as_str().unwrap_or_default().to_string();
    copy[label] = json!(format!("{current}（冲突副本）"));
    copy
}

/// `notes/a.md` becomes `notes/a (冲突副本 abc123 20261102-0930).md`.
pub(super) fn conflict_name(rel: &str, device: &str, at: &str) -> String {
    let (dir, file) = rel
        .rsplit_once('/')
        .map_or(("", rel), |(dir, file)| (dir, file));
    let (stem, extension) = match file.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (file, String::new()),
    };
    let short: String = device.chars().take(6).collect();
    let name = format!("{stem} (冲突副本 {short} {at}){extension}");
    if dir.is_empty() {
        name
    } else {
        format!("{dir}/{name}")
    }
}
