use capsio_core::storage::{read_workspace, Storage};
use serde::Serialize;
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;
mod agent;
mod ai;
mod browser;
mod code;
mod collaboration;
mod documents;
mod error;
mod experiments;
mod git;
mod ipc;
mod literature;
mod platform;
mod radar;
mod remote;
mod research;
mod testing;
mod translation;

pub use experiments::runner::run as run_managed_experiment;
pub use platform::data_location::migrate_offline as migrate_storage_offline;

struct AppState {
    storage: Arc<Storage>,
    files: Arc<capsio_core::research::ResearchFiles>,
    legacy: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoadResult {
    workspace: Option<Value>,
    directory: String,
    legacy_available: bool,
}

#[tauri::command]
async fn workspace_load(state: State<'_, AppState>) -> Result<LoadResult, String> {
    let storage = state.storage.clone();
    let legacy = state.legacy.clone();
    crate::ipc::blocking(move || {
        let workspace = storage.load()?;
        platform::network::update(workspace.as_ref());
        Ok(LoadResult {
            workspace,
            directory: storage.directory().display().to_string(),
            legacy_available: legacy.join("workspace.json").is_file(),
        })
    })
    .await
}

#[tauri::command]
async fn workspace_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    workspace: Value,
    expected_revision: u64,
) -> Result<Value, String> {
    let storage = state.storage.clone();
    let files = state.files.clone();
    crate::ipc::blocking(move || {
        let (current, saved) =
            storage.save_with(workspace, expected_revision, |current, next| {
                if let Some(current) = current {
                    collaboration::permissions::validate_changes(current, next)?;
                }
                experiments::catalog::validate_changes(&storage, &files, current, next)?;
                if let Some(terminal) = app.try_state::<experiments::terminal::TerminalState>() {
                    terminal.protect(current, Some(next))?;
                }
                if let Some(python) = app.try_state::<experiments::python::PythonState>() {
                    python.protect(current, Some(next))?;
                }
                app.state::<agent::AgentState>()
                    .protect(current, Some(next), None)?;
                app.state::<experiments::ExperimentState>()
                    .protect(current, Some(next))?;
                Ok(())
            })?;
        platform::network::update(Some(&saved));
        if ["model", "translation", "translationModel"]
            .iter()
            .any(|key| {
                current.as_ref().map(|data| &data["settings"][key]) != Some(&saved["settings"][key])
            })
        {
            translation::yita::refresh(&app);
        }
        if ["model", "translationModel", "translationAutoMode"]
            .iter()
            .any(|key| {
                current.as_ref().map(|data| &data["settings"][key]) != Some(&saved["settings"][key])
            })
        {
            translation::translator::refresh_model(&app);
        }
        Ok(saved)
    })
    .await
}

#[tauri::command]
async fn workspace_restore(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let storage = state.storage.clone();
    crate::ipc::blocking(move || {
        app.state::<agent::AgentState>().protect(None, None, None)?;
        app.state::<experiments::ExperimentState>()
            .protect(None, None)?;
        if let Some(terminal) = app.try_state::<experiments::terminal::TerminalState>() {
            terminal.protect(None, None)?;
        }
        if let Some(python) = app.try_state::<experiments::python::PythonState>() {
            python.protect(None, None)?;
        }
        storage.restore()
    })
    .await
}

#[tauri::command]
async fn workspace_migrate_legacy(state: State<'_, AppState>) -> Result<Value, String> {
    let storage = state.storage.clone();
    let legacy = state.legacy.clone();
    crate::ipc::blocking(move || storage.migrate_legacy(&legacy)).await
}

#[tauri::command]
async fn workspace_import(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<Value>, String> {
    let storage = state.storage.clone();
    crate::ipc::blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("Capsio JSON", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        app.state::<agent::AgentState>().protect(None, None, None)?;
        app.state::<experiments::ExperimentState>()
            .protect(None, None)?;
        if let Some(terminal) = app.try_state::<experiments::terminal::TerminalState>() {
            terminal.protect(None, None)?;
        }
        if let Some(python) = app.try_state::<experiments::python::PythonState>() {
            python.protect(None, None)?;
        }
        storage.import(read_workspace(&path)?).map(Some)
    })
    .await
}

#[tauri::command]
async fn workspace_export(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let storage = state.storage.clone();
    crate::ipc::blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("Capsio JSON", &["json"])
            .set_file_name("capsio-workspace.json")
            .blocking_save_file()
        else {
            return Ok(false);
        };
        storage.export(&file.into_path().map_err(|e| e.to_string())?)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
async fn choose_directory(
    app: tauri::AppHandle,
    start: Option<String>,
) -> Result<Option<String>, String> {
    crate::ipc::blocking(move || {
        let mut dialog = app.dialog().file();
        if let Some(start) = start.filter(|s| std::path::Path::new(s).is_dir()) {
            dialog = dialog.set_directory(start);
        }
        dialog
            .blocking_pick_folder()
            .map(|p| {
                p.into_path()
                    .map(|p| p.display().to_string())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
}

// Generate native application metadata once, shared by production and IPC tests.
// On macOS the macro embeds Info.plist under a fixed symbol, so a second
// invocation in the same crate fails to link.
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(debug_assertions)]
    let isolated_smoke = std::env::var_os("CAPSIO_NATIVE_SMOKE").is_some();
    #[cfg(not(debug_assertions))]
    let isolated_smoke = false;
    let mut context = app_context::<tauri::Wry>();
    // Resolve and migrate before WebView2 opens any profile in the old directory.
    context.config_mut().app.windows[0].create = false;
    let builder = if isolated_smoke {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(browser::BrowserState::default())
        .manage(translation::translation_window::WindowState::default())
        .manage(translation::yita::YitaState::default())
        .manage(agent::papers::PaperState::default())
        .manage(literature::library_import::ImportState::default())
        .manage(remote::RemoteState::default())
        .manage(translation::translator::TranslatorState::default())
        .manage(radar::worker::RadarState::default())
        .manage(agent::account::AccountState::default())
        .manage(platform::runtimes::RuntimeSyncLock::default())
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(chat) = window.app_handle().try_state::<ai::stream::ChatState>() {
                    chat.close_owner(window.label());
                }
                window
                    .app_handle()
                    .state::<agent::papers::PaperState>()
                    .close_owner(window.label());
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                translation::yita::stop(window.app_handle());
            }
            // Projects open inside the main window; closing it takes its browser tabs,
            // terminals, Python checks and AI engines with it.
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                browser::close_owner(window.app_handle(), window.label());
                if let Some(agent) = window.app_handle().try_state::<agent::AgentState>() {
                    agent.close_all();
                }
                if let Some(terminal) = window
                    .app_handle()
                    .try_state::<experiments::terminal::TerminalState>()
                {
                    terminal.close_all();
                }
                if let Some(python) = window
                    .app_handle()
                    .try_state::<experiments::python::PythonState>()
                {
                    python.stop_all();
                }
            }
        })
        .setup(move |app| {
            let (directory, location) = platform::data_location::prepare().map_err(|error| {
                rfd::MessageDialog::new()
                    .set_title("Capsio 数据位置")
                    .set_level(rfd::MessageLevel::Error)
                    .set_description(format!(
                        "{error}\n请确认安装目录可写、目标文件夹为空，且旧应用已关闭。"
                    ))
                    .show();
                std::io::Error::other(error)
            })?;
            let profile = location.container.join("ui-profile");
            if let Err(error) = agent::scratch::Scratch::cleanup_expired(&location.container) {
                eprintln!("Capsio 过期临时目录清理失败：{error}");
            }
            app.manage(location);
            let legacy = app
                .path()
                .data_dir()?
                .join("capsio-desktop-sample/workspace");
            app.manage(literature::library::LibraryState::new(directory.clone()));
            app.manage(agent::AgentState::default());
            app.manage(ai::stream::ChatState::default());
            app.manage(experiments::ExperimentState::new(
                directory.join("experiments"),
            ));
            app.manage(experiments::terminal::TerminalState::default());
            app.manage(experiments::python::PythonState::new(
                directory.join("environment-tasks"),
            ));
            app.manage(AppState {
                files: Arc::new(capsio_core::research::ResearchFiles::new(directory.clone())),
                storage: Arc::new(Storage::open(directory).map_err(std::io::Error::other)?),
                legacy,
            });
            // Background work may start before the window loads the workspace.
            platform::network::update(
                app.state::<AppState>()
                    .storage
                    .load()
                    .ok()
                    .flatten()
                    .as_ref(),
            );
            #[cfg(debug_assertions)]
            if isolated_smoke {
                let data = app.state::<AppState>().storage.directory().to_path_buf();
                if !data.to_string_lossy().contains(".test-artifacts") {
                    return Err("native smoke requires an isolated test directory".into());
                }
                if std::env::var_os("CAPSIO_NATIVE_UI").is_some() {
                    testing::literature_smoke::seed_ui(app.handle())?;
                }
            }
            tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .data_directory(profile)
                .build()?;
            if !isolated_smoke {
                platform::tray::install(app.handle())?;
                translation::translator::start(app.handle());
                radar::worker::start(app.handle());
                literature::connector::start(app.handle());
            }
            translation::yita::refresh(app.handle());
            #[cfg(debug_assertions)]
            if isolated_smoke && std::env::var_os("CAPSIO_NATIVE_UI").is_none() {
                testing::literature_smoke::start(app.handle().clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            platform::updates::updates_configured,
            platform::updates::updates_prepare,
            platform::runtimes::runtimes_status,
            platform::runtimes::runtimes_sync,
            literature::library::library_choose,
            literature::library::library_ensure_managed,
            literature::library::library_import_source,
            literature::library::library_command,
            literature::library::library_open,
            literature::library::library_pdf,
            literature::library::library_read_file,
            literature::library::library_note,
            literature::library::library_record,
            literature::library::library_references,
            literature::library_import::library_import_sources,
            literature::library_import::library_import_pick,
            literature::library_import::library_import_preview,
            literature::library_import::library_import_run,
            literature::library_import::library_import_cancel,
            remote::remote_hosts,
            remote::remote_connect,
            remote::remote_disconnect,
            remote::remote_list,
            remote::remote_resolve,
            remote::remote_read,
            remote::remote_write,
            remote::remote_create,
            remote::remote_rename,
            remote::remote_delete,
            remote::remote_terminal,
            translation::translator::translation_status,
            translation::translator::translation_open,
            translation::translator::translation_pdf,
            translation::translator::translation_retranslate,
            translation::translator::translation_resume,
            translation::translator::translation_save,
            translation::translator::translation_reveal,
            radar::commands::radar_visit,
            radar::commands::radar_view,
            radar::commands::radar_feedback,
            radar::commands::radar_save,
            radar::commands::radar_clear,
            radar::commands::radar_note,
            radar::commands::radar_context,
            radar::commands::radar_digest,
            documents::notes::note_image,
            literature::library::library_external,
            literature::library::library_import_bytes,
            browser::browser_command,
            translation::translation_window::translation_window,
            translation::yita::translation_service,
            workspace_load,
            workspace_save,
            workspace_restore,
            workspace_migrate_legacy,
            workspace_import,
            workspace_export,
            choose_directory,
            platform::data_location::storage_location,
            platform::data_location::renamed_app,
            platform::data_location::uninstall_renamed_app,
            platform::data_location::storage_schedule,
            platform::data_location::storage_cancel,
            platform::data_location::storage_adopt,
            research::research_list_files,
            research::research_read_file,
            research::research_write_file,
            research::research_create_directory,
            research::research_read_binary,
            research::research_reveal,
            research::project_folders,
            documents::attachments::doc_attachment,
            literature::weblink::web_link_preview,
            literature::weblink::web_link_import,
            research::research_locate,
            research::research_open_system,
            research::research_restore_file,
            documents::writing::writing_tex_status,
            documents::writing::writing_compile,
            documents::writing::writing_cancel,
            documents::writing::writing_pdf,
            documents::writing::writing_synctex,
            documents::writing::writing_export_pdf,
            documents::writing::writing_import_zip,
            documents::writing::writing_clone,
            documents::writing::writing_export_source,
            documents::docs::docs_list,
            documents::docs::docs_read,
            documents::docs::docs_write,
            documents::docs::docs_purge,
            documents::docs::docs_search,
            documents::docs::docs_history,
            documents::docs::docs_merge,
            documents::docs::docs_export,
            documents::docs::docs_save_file,
            documents::docs::docs_import,
            documents::docs::docs_agent_respond,
            research::research_import_pdf,
            research::research_read_pdf,
            literature::reader::reader_outline,
            research::research_git_status,
            research::research_git_diff,
            git::code_git_inspect,
            git::code_git_diff,
            git::code_git_action,
            experiments::experiment_start,
            experiments::catalog::experiment_prepare,
            experiments::trust::experiment_trust,
            experiments::python::python_command,
            experiments::terminal::terminal_command,
            experiments::terminal::development_snapshot,
            experiments::experiment_list,
            experiments::experiment_stop,
            experiments::experiment_log,
            experiments::experiment_artifacts,
            experiments::experiment_read_artifact,
            ai::research_ask_ai,
            ai::research_list_models,
            ai::research_test_model,
            ai::verification::research_verify_model,
            ai::stream::research_chat_stream,
            ai::stream::research_chat_cancel,
            agent::agent_status,
            agent::agent_handshake,
            agent::account::chatgpt_account,
            agent::account::chatgpt_login,
            agent::account::chatgpt_login_cancel,
            agent::account::chatgpt_logout,
            agent::account::chatgpt_usage,
            agent::account::chatgpt_models,
            agent::agent_domains,
            agent::materials::agent_context,
            agent::skills::agent_skills,
            agent::papers::agent_paper_ready,
            agent::papers::agent_paper_stop,
            agent::papers::agent_paper_source,
            agent::papers::agent_paper_complete,
            agent::agent_start_thread,
            agent::agent_windows_sandbox_setup,
            agent::attachments::agent_attachment_save,
            agent::agent_start_turn,
            agent::agent_steer,
            agent::agent_interrupt,
            agent::agent_goal,
            agent::agent_revert,
            agent::agent_events,
            agent::agent_respond,
            agent::agent_release,
            platform::credentials::secret_save,
            platform::credentials::secret_load,
            platform::credentials::secret_clear,
            collaboration::collaboration_status,
            collaboration::collaboration_configure,
            collaboration::collaboration_health,
            collaboration::collaboration_report_error,
            collaboration::collaboration_submit_feedback,
            collaboration::collaboration_send_code,
            collaboration::collaboration_login,
            collaboration::collaboration_sign_in,
            collaboration::collaboration_account,
            collaboration::collaboration_set_name,
            collaboration::collaboration_contact,
            collaboration::collaboration_logout,
            collaboration::collaboration_access_token,
            collaboration::collaboration_model_token,
            collaboration::collaboration_billing,
            collaboration::collaboration_billing_usage,
            collaboration::collaboration_redeem,
            collaboration::collaboration_devices,
            collaboration::collaboration_revoke_device,
            collaboration::collaboration_projects,
            collaboration::collaboration_create_project,
            collaboration::collaboration_project_members,
            collaboration::collaboration_invite_member,
            collaboration::collaboration_remove_member,
            collaboration::collaboration_sync_project,
            collaboration::collaboration_sync_state,
            collaboration::collaboration_set_project_sync,
            collaboration::collaboration_conflict_preview,
            collaboration::collaboration_resolve_conflict,
        ])
        .run(context)
        .expect("Capsio failed to start");
}
