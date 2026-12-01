//! Files attached to a chat: saved in the data directory, under a name every system accepts,
//! where the chat's agent can read all of it.

use super::*;

/// Files attached to one chat, kept in the data directory rather than in the user's folders.
pub fn attachment_dir(data: &std::path::Path, project: &str, conversation: &str) -> PathBuf {
    data.join("agent")
        .join("attachments")
        .join(project)
        .join(conversation)
}

const ATTACHMENT_LIMIT: usize = 100 * 1024 * 1024;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SavedAttachment {
    pub path: String,
    pub name: String,
}

/// Keep a file attached to a chat where its agent can read all of it.
#[tauri::command]
pub async fn agent_attachment_save(
    app: tauri::AppHandle,
    view: tauri::Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<SavedAttachment, String> {
    crate::ipc::trusted(&view)?;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Target {
        project_id: String,
        conversation_id: String,
        name: String,
    }
    // ASCII JSON escapes keep Chinese file names valid in HTTP headers.
    let target: Target = serde_json::from_str(
        request
            .headers()
            .get("x-capsio-file")
            .and_then(|value| value.to_str().ok())
            .ok_or("缺少附件信息。")?,
    )
    .map_err(|_| "附件信息无效。")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("附件内容无效。".into());
    };
    let bytes = bytes.clone();
    let data = app.state::<AppState>().storage.directory().to_path_buf();
    blocking(move || {
        save_attachment(
            &data,
            &target.project_id,
            &target.conversation_id,
            &target.name,
            &bytes,
        )
    })
    .await
}

pub(super) fn save_attachment(
    data: &std::path::Path,
    project: &str,
    conversation: &str,
    name: &str,
    bytes: &[u8],
) -> Result<SavedAttachment, String> {
    session_key(project, conversation)?;
    if bytes.len() > ATTACHMENT_LIMIT {
        return Err("附件不能超过 100 MiB。".into());
    }
    let name = attachment_name(name)?;
    let dir = attachment_dir(data, project, conversation);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name.as_str(), ""),
    };
    // The same file attached again is reused; a different one keeps both.
    for index in 0..1000 {
        let candidate = if index == 0 {
            name.clone()
        } else {
            format!("{stem} ({index}){extension}")
        };
        let path = dir.join(&candidate);
        match std::fs::read(&path) {
            Ok(existing) if existing == bytes => {}
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                capsio_core::storage::write_atomic_bytes(&path, bytes)?;
            }
            Err(error) => return Err(error.to_string()),
        }
        return Ok(SavedAttachment {
            path: path.display().to_string(),
            name: candidate,
        });
    }
    Err("同名附件过多，请改名后再附加。".into())
}

pub(super) fn attachment_name(name: &str) -> Result<String, String> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = base
        .chars()
        .filter(|&c| !capsio_core::paths::refused_in_name(c))
        .collect();
    let clean = clean.trim().trim_end_matches(['.', ' ']).to_string();
    if clean.is_empty()
        || clean.starts_with('.')
        || clean.len() > 200
        || capsio_core::paths::windows_device(&clean)
    {
        return Err("附件文件名无效。".into());
    }
    Ok(clean)
}

#[cfg(test)]
mod name_rules {
    use crate::testing::path_cases::name_cases;

    /// What the agent makes of each attachment name today (a refused name gives "!"), pinned
    /// before the name cleaners are merged.
    #[test]
    fn agent_attachment_names_drop_refused_characters_and_refuse_reserved_names() {
        let made: Vec<String> = name_cases()
            .iter()
            .map(|n| super::attachment_name(n).unwrap_or_else(|_| "!".into()))
            .collect();
        let mut expected: Vec<String> = [
            "report.pdf",
            "bc.txt",
            "spaced   name",
            "trailing",
            "!",
            "!",
            "!",
            "!",
            "!",
            "!",
            "tabname",
            "数据集 v2.csv",
        ]
        .map(String::from)
        .to_vec();
        expected.push(format!("{}.pdf", "x".repeat(130)));
        assert_eq!(made, expected);
    }
}
