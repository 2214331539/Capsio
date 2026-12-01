//! Cloud project management, membership, sync, and conflict resolution IPC commands.
use super::*;

#[tauri::command]
pub async fn collaboration_projects<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    trusted(&view)?;
    let current = read(&state)?;
    auth_request(
        &state,
        &current.endpoint,
        "/projects",
        reqwest::Method::GET,
        None,
    )
    .await
}

/// Create a cloud project. Passing a local project's id publishes that project,
/// so its files and records stay linked to it on every device.
#[tauri::command]
pub async fn collaboration_create_project<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    name: String,
    project_id: Option<String>,
) -> Result<Value, String> {
    trusted(&view)?;
    let name = name.trim();
    if name.is_empty() || name.len() > 160 {
        return Err("协作项目名称无效。".into());
    }
    let mut payload = json!({"name": name});
    if let Some(id) = project_id {
        if !valid_token(&id, 80) || id.len() < 8 {
            return Err("协作项目标识无效。".into());
        }
        payload["id"] = json!(id);
    }
    let current = read(&state)?;
    auth_request(
        &state,
        &current.endpoint,
        "/projects",
        reqwest::Method::POST,
        Some(payload),
    )
    .await
}

#[tauri::command]
pub async fn collaboration_project_members<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Value, String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    let current = read(&state)?;
    auth_request(
        &state,
        &current.endpoint,
        &format!("/projects/{project_id}/members"),
        reqwest::Method::GET,
        None,
    )
    .await
}

#[tauri::command]
pub async fn collaboration_invite_member<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    project_id: String,
    phone: String,
    role: String,
) -> Result<Value, String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    let phone = phone.trim();
    if phone.is_empty() || phone.len() > 40 {
        return Err("手机号无效。".into());
    }
    if !matches!(role.as_str(), "editor" | "reviewer" | "viewer") {
        return Err("成员权限无效。".into());
    }
    let current = read(&state)?;
    auth_request(
        &state,
        &current.endpoint,
        &format!("/projects/{project_id}/members"),
        reqwest::Method::POST,
        Some(json!({"phone": phone, "role": role})),
    )
    .await
}

/// Remove a member or a pending invitation (`invite:<phone>`); members may remove themselves.
#[tauri::command]
pub async fn collaboration_remove_member<R: tauri::Runtime>(
    view: Webview<R>,
    state: State<'_, AppState>,
    project_id: String,
    member_id: String,
) -> Result<Value, String> {
    trusted(&view)?;
    let target = match member_id.strip_prefix("invite:") {
        Some(phone)
            if !phone.is_empty()
                && phone.len() <= 20
                && phone.bytes().all(|b| b.is_ascii_digit()) =>
        {
            format!("invite%3A{phone}")
        }
        None if valid_token(&member_id, 80) => member_id.clone(),
        _ => return Err("成员标识无效。".into()),
    };
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    let current = read(&state)?;
    auth_request(
        &state,
        &current.endpoint,
        &format!("/projects/{project_id}/members/{target}"),
        reqwest::Method::DELETE,
        None,
    )
    .await
}

/// Bring one synced project up to date with the server, both ways.
#[tauri::command]
pub async fn collaboration_sync_project<R: tauri::Runtime>(
    view: Webview<R>,
    app: AppHandle<R>,
    project_id: String,
) -> Result<sync::Outcome, String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    let state = app.state::<AppState>();
    let config = snapshot(&state)?;
    if !config.enabled {
        return Err("协作同步已关闭。".into());
    }
    if !config.authenticated {
        return Err("请先登录协作账号。".into());
    }
    let _running = sync::Running::start(&project_id)?;
    if sync::load_state(state.storage.directory(), &project_id)?.paused {
        return Err("此设备上的项目同步已关闭。".into());
    }
    let _ = app.emit("collaboration-updated", json!({"projectId": project_id}));
    let library = app.state::<crate::literature::library::LibraryState>();
    // New literature folders stay with the rest of the data, on the disk the user chose.
    let documents = app
        .state::<crate::platform::data_location::DataLocation>()
        .container
        .join("Literature");
    let device = sync::Device {
        storage: &state.storage,
        files: &state.files,
        library: &library.service,
        device_id: config.client_id.clone(),
        documents,
    };
    let remote = sync::Remote::Http {
        state: &state,
        endpoint: config.endpoint.clone(),
    };
    let result = async {
        let projects = auth_request(
            &state,
            &config.endpoint,
            "/projects",
            reqwest::Method::GET,
            None,
        )
        .await?;
        let member = projects["projects"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|p| p["id"] == project_id);
        let role = member.and_then(|p| p["role"].as_str()).unwrap_or("viewer");
        if permissions::remember_role(&state.storage, &project_id, role)? {
            let _ = app.emit(
                "collaboration-synced",
                json!({"projectId": project_id, "changed":["project"]}),
            );
        }
        if member.is_none() {
            return Err("你已不再是此云端项目的成员。本机副本保留为只读。".into());
        }
        sync::sync(&device, &remote, &project_id).await
    }
    .await;
    if let Err(error) = &result {
        sync::record_error(state.storage.directory(), &project_id, error);
    }
    drop(_running);
    let _ = app.emit("collaboration-updated", json!({"projectId": project_id}));
    match result {
        Ok(outcome) => {
            let _ = app.emit(
                "collaboration-synced",
                json!({"projectId": project_id, "changed": outcome.changed}),
            );
            if outcome.changed.contains("library") {
                let _ = app.emit("library-changed", json!({"projectId": project_id}));
            }
            Ok(outcome)
        }
        Err(error) => Err(error),
    }
}

/// Local inspection shares the device mapping with the sync engine.
fn with_device<R: tauri::Runtime, T>(
    app: &AppHandle<R>,
    action: impl FnOnce(&sync::Device<'_>) -> Result<T, String>,
) -> Result<T, String> {
    let state = app.state::<AppState>();
    let library = app.state::<crate::literature::library::LibraryState>();
    let device = sync::Device {
        storage: &state.storage,
        files: &state.files,
        library: &library.service,
        device_id: String::new(),
        documents: PathBuf::new(),
    };
    action(&device)
}

#[tauri::command]
pub async fn collaboration_sync_state<R: tauri::Runtime>(
    view: Webview<R>,
    app: AppHandle<R>,
    project_id: String,
) -> Result<Value, String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    crate::ipc::blocking(move || {
        with_device(&app, |device| {
            let current = sync::load_state(device.storage.directory(), &project_id)?;
            let pending = sync::resolution::pending(device, &project_id, &current);
            Ok(json!({
                "lastSyncAt": current.last_sync_at,
                "lastError": current.last_error.as_ref().or_else(|| pending.as_ref().err()),
                "conflicts": current.conflicts,
                "paused": current.paused,
                "syncing": sync::Running::contains(&project_id),
                "pending": pending.as_ref().ok(),
                "skipped": current.skipped,
                "deferred": current.deferred,
                "tracked": current.entries.values().filter(|entry| entry.hash.is_some()).count(),
                "libraryRoot": device.library.root(&project_id).ok().flatten().map(|p| p.display().to_string()),
            }))
        })
    }).await
}

#[tauri::command]
pub async fn collaboration_set_project_sync<R: tauri::Runtime>(
    view: Webview<R>,
    app: AppHandle<R>,
    project_id: String,
    enabled: bool,
) -> Result<(), String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    crate::ipc::blocking(move || {
        let _running = sync::Running::start(&project_id)?;
        sync::resolution::set_paused(
            app.state::<AppState>().storage.directory(),
            &project_id,
            !enabled,
        )?;
        drop(_running);
        let _ = app.emit("collaboration-updated", json!({"projectId": project_id}));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn collaboration_conflict_preview<R: tauri::Runtime>(
    view: Webview<R>,
    app: AppHandle<R>,
    project_id: String,
    conflict: sync::resolution::ConflictKey,
) -> Result<sync::resolution::Preview, String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    crate::ipc::blocking(move || {
        let _running = sync::Running::start(&project_id)?;
        with_device(&app, |device| {
            sync::resolution::preview(device, &project_id, &conflict)
        })
    })
    .await
}

#[tauri::command]
pub async fn collaboration_resolve_conflict<R: tauri::Runtime>(
    view: Webview<R>,
    app: AppHandle<R>,
    project_id: String,
    conflict: sync::resolution::ConflictKey,
    token: String,
    choice: sync::resolution::Choice,
) -> Result<(), String> {
    trusted(&view)?;
    if !valid_token(&project_id, 80) {
        return Err("协作项目标识无效。".into());
    }
    crate::ipc::blocking(move || {
        let _running = sync::Running::start(&project_id)?;
        with_device(&app, |device| {
            sync::resolution::resolve(device, &project_id, &conflict, &token, choice)
        })?;
        drop(_running);
        let _ = app.emit("collaboration-updated", json!({"projectId": project_id}));
        let _ = app.emit("library-changed", json!({"projectId": project_id}));
        let _ = app.emit(
            "collaboration-synced",
            json!({"projectId": project_id, "changed":[conflict.domain]}),
        );
        Ok(())
    })
    .await
}
