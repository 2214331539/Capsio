#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sfx;
mod win;

use serde::{Deserialize, Serialize};
use sfx::SfxManifest;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State};

const PROGRESS_EVENT: &str = "installer-progress";

struct InstallerState {
    exe_path: PathBuf,
    manifest: Option<SfxManifest>,
    preview_mode: bool,
    uninstall_mode: bool,
    uninstall_dir: Option<PathBuf>,
    busy: Mutex<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallerInfo {
    mode: String, // "install" | "upgrade" | "uninstall" | "preview"
    version: String,
    existing_version: Option<String>,
    install_dir: String,
    payload_bytes: u64,
    required_bytes: u64,
    free_bytes: u64,
    file_count: u64,
    has_user_data: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallOptions {
    install_dir: String,
    desktop_shortcut: bool,
    start_menu_shortcut: bool,
    launch_after: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload {
    phase: String, // "preparing" | "extracting" | "registering" | "done" | "error"
    percent: f64,
    stage_index: u8, // 0..=3
    headline: String,
    detail: String,
    files_done: u64,
    total_files: u64,
    speed_mbps: f64,
    eta_seconds: u64,
    elapsed_seconds: f64,
    auto_launching: bool,
    error: Option<String>,
}

fn normalize_selected_dir(selected: &Path) -> PathBuf {
    let name = selected
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if name.eq_ignore_ascii_case("capsio")
        || selected.join("capsio.exe").is_file()
        || selected.join("CapsioData").is_dir()
    {
        selected.to_path_buf()
    } else {
        selected.join("Capsio")
    }
}

#[tauri::command]
fn get_installer_info(state: State<'_, InstallerState>) -> InstallerInfo {
    if state.uninstall_mode {
        let dir = state
            .uninstall_dir
            .clone()
            .or_else(|| state.exe_path.parent().map(Path::to_path_buf))
            .unwrap_or_else(win::default_install_dir);
        let (_, existing_version) = win::detect_existing_install()
            .unwrap_or_else(|| (dir.clone(), Some(env!("CARGO_PKG_VERSION").to_string())));
        return InstallerInfo {
            mode: "uninstall".into(),
            version: existing_version
                .clone()
                .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string()),
            existing_version,
            has_user_data: dir.join("CapsioData").is_dir(),
            install_dir: dir.to_string_lossy().into_owned(),
            payload_bytes: 0,
            required_bytes: 0,
            free_bytes: win::free_disk_space(&dir),
            file_count: 0,
        };
    }

    let existing = win::detect_existing_install();
    let (install_dir, existing_version) = match existing {
        Some((dir, ver)) => (dir, ver),
        None => (win::default_install_dir(), None),
    };
    let mode = if state.preview_mode {
        "preview".to_string()
    } else if existing_version.is_some() || install_dir.join("capsio.exe").is_file() {
        "upgrade".to_string()
    } else {
        "install".to_string()
    };

    let (version, payload_bytes, required_bytes, file_count) = match &state.manifest {
        Some(m) => (
            m.version.clone(),
            m.payload_len,
            m.uncompressed_bytes,
            m.file_count,
        ),
        None => (
            env!("CARGO_PKG_VERSION").to_string(),
            520 * 1024 * 1024,
            1750 * 1024 * 1024,
            2400,
        ),
    };

    InstallerInfo {
        mode,
        version,
        existing_version,
        has_user_data: install_dir.join("CapsioData").is_dir(),
        free_bytes: win::free_disk_space(&install_dir),
        install_dir: install_dir.to_string_lossy().into_owned(),
        payload_bytes,
        required_bytes,
        file_count,
    }
}

#[tauri::command]
fn pick_directory(current: String) -> Option<serde_json::Value> {
    let mut dialog = rfd::FileDialog::new().set_title("选择 Capsio 安装目录");
    let cur = PathBuf::from(&current);
    if let Some(start) = if cur.exists() {
        Some(cur.as_path())
    } else {
        cur.parent().filter(|p| p.exists())
    } {
        dialog = dialog.set_directory(start);
    }
    let picked = dialog.pick_folder()?;
    let normalized = normalize_selected_dir(&picked);
    let free = win::free_disk_space(&normalized);
    Some(serde_json::json!({
        "installDir": normalized.to_string_lossy(),
        "freeBytes": free,
        "hasUserData": normalized.join("CapsioData").is_dir(),
    }))
}

#[tauri::command]
fn check_disk_space(path: String) -> serde_json::Value {
    let p = PathBuf::from(path.trim());
    serde_json::json!({
        "freeBytes": win::free_disk_space(&p),
        "hasUserData": p.join("CapsioData").is_dir(),
    })
}

fn run_install_blocking(
    exe_path: &Path,
    manifest: &SfxManifest,
    options: &InstallOptions,
    mut emit: impl FnMut(ProgressPayload),
) -> Result<(), String> {
    let started = Instant::now();
    let target = PathBuf::from(options.install_dir.trim());
    if target.as_os_str().is_empty() {
        return Err("请选择有效的安装目录。".into());
    }
    let free = win::free_disk_space(&target);
    if free > 0 && free < manifest.uncompressed_bytes + 64 * 1024 * 1024 {
        return Err(format!(
            "目标磁盘可用空间不足（需要约 {:.1} GB，当前可用 {:.1} GB）。",
            (manifest.uncompressed_bytes as f64) / (1024.0 * 1024.0 * 1024.0),
            (free as f64) / (1024.0 * 1024.0 * 1024.0),
        ));
    }

    emit(ProgressPayload {
        phase: "preparing".into(),
        percent: 2.0,
        stage_index: 0,
        headline: "正在校验安装包完整性".into(),
        detail: "SHA-256 校验通过前不会改动现有安装目录…".into(),
        files_done: 0,
        total_files: manifest.file_count,
        speed_mbps: 0.0,
        eta_seconds: 5,
        elapsed_seconds: started.elapsed().as_secs_f64(),
        auto_launching: false,
        error: None,
    });

    sfx::verify_payload_sha256(exe_path, manifest)?;

    emit(ProgressPayload {
        phase: "preparing".into(),
        percent: 3.5,
        stage_index: 0,
        headline: "正在准备安装环境".into(),
        detail: "检查并安全关闭旧进程…".into(),
        files_done: 0,
        total_files: manifest.file_count,
        speed_mbps: 0.0,
        eta_seconds: 4,
        elapsed_seconds: started.elapsed().as_secs_f64(),
        auto_launching: false,
        error: None,
    });

    win::stop_running_in(&target);
    win::cleanup_legacy_layout(&target);

    sfx::extract_payload(exe_path, manifest, &target, |p| {
        let ratio = (p.bytes_written as f64 / p.total_bytes as f64).clamp(0.0, 1.0);
        let percent = 4.0 + ratio * 88.0;
        let stage_index = if p.current_item.starts_with("engines/") {
            1
        } else if ratio < 0.15 {
            0
        } else {
            1
        };
        let remaining_bytes = p.total_bytes.saturating_sub(p.bytes_written) as f64;
        let eta = if p.speed_mbps > 1.0 {
            ((remaining_bytes / (1024.0 * 1024.0)) / p.speed_mbps).ceil() as u64
        } else {
            0
        };
        let headline = if stage_index == 0 {
            "正在部署核心主程序"
        } else {
            "正在部署内置引擎"
        };
        emit(ProgressPayload {
            phase: "extracting".into(),
            percent,
            stage_index,
            headline: headline.into(),
            detail: p.current_item,
            files_done: p.files_done,
            total_files: p.total_files,
            speed_mbps: p.speed_mbps,
            eta_seconds: eta,
            elapsed_seconds: started.elapsed().as_secs_f64(),
            auto_launching: false,
            error: None,
        });
    })?;

    emit(ProgressPayload {
        phase: "registering".into(),
        percent: 95.0,
        stage_index: 2,
        headline: "正在注册快捷方式与卸载入口".into(),
        detail: "写入卸载程序与系统登记信息…".into(),
        files_done: manifest.file_count,
        total_files: manifest.file_count,
        speed_mbps: 0.0,
        eta_seconds: 1,
        elapsed_seconds: started.elapsed().as_secs_f64(),
        auto_launching: false,
        error: None,
    });

    sfx::write_uninstaller_stub(exe_path, manifest.stub_len, &target.join("uninstall.exe"))?;
    win::create_shortcuts(
        &target,
        options.desktop_shortcut,
        options.start_menu_shortcut,
    )?;
    win::register_installation(&target, &manifest.version, manifest.uncompressed_bytes)?;

    emit(ProgressPayload {
        phase: "done".into(),
        percent: 100.0,
        stage_index: 3,
        headline: "Capsio 已准备就绪".into(),
        detail: target.to_string_lossy().into_owned(),
        files_done: manifest.file_count,
        total_files: manifest.file_count,
        speed_mbps: 0.0,
        eta_seconds: 0,
        elapsed_seconds: started.elapsed().as_secs_f64(),
        auto_launching: options.launch_after,
        error: None,
    });
    Ok(())
}

#[tauri::command]
fn start_install(
    app: tauri::AppHandle,
    state: State<'_, InstallerState>,
    options: InstallOptions,
) -> Result<(), String> {
    {
        let mut busy = state.busy.lock().map_err(|e| e.to_string())?;
        if *busy {
            return Err("安装正在进行中。".into());
        }
        *busy = true;
    }

    let exe_path = state.exe_path.clone();
    let manifest = state.manifest.clone();
    let preview_mode = state.preview_mode;

    std::thread::spawn(move || {
        let app_emit = app.clone();
        let res = match (preview_mode, manifest.as_ref()) {
            (false, Some(manifest)) => {
                run_install_blocking(&exe_path, manifest, &options, |payload| {
                    let _ = app_emit.emit(PROGRESS_EVENT, payload);
                })
            }
            _ => {
                // Smooth interactive preview simulation for visual/UX inspection.
                let started = Instant::now();
                let steps: &[(f64, u8, &str, &str, u64, f64, u64)] = &[
                    (8.0, 0, "正在部署核心主程序", "capsio.exe", 12, 420.0, 4),
                    (18.0, 0, "正在部署核心主程序", "tectonic.exe", 64, 465.0, 3),
                    (
                        34.0,
                        1,
                        "正在部署内置引擎",
                        "engines/codex/bin/codex.exe",
                        540,
                        510.0,
                        3,
                    ),
                    (
                        52.0,
                        1,
                        "正在部署内置引擎",
                        "engines/quick-translate/capsio-translate.exe",
                        1120,
                        495.0,
                        2,
                    ),
                    (
                        72.0,
                        1,
                        "正在部署内置引擎",
                        "engines/pdf-translate/python/python.exe",
                        1840,
                        528.0,
                        1,
                    ),
                    (
                        86.0,
                        1,
                        "正在部署内置引擎",
                        "engines/latex-cache/seed.json",
                        2290,
                        488.0,
                        1,
                    ),
                    (
                        95.0,
                        2,
                        "正在注册快捷方式与卸载入口",
                        "写入桌面快捷方式与卸载程序…",
                        2400,
                        0.0,
                        1,
                    ),
                ];
                for &(pct, stage, headline, detail, files_done, speed, eta) in steps {
                    let _ = app_emit.emit(
                        PROGRESS_EVENT,
                        ProgressPayload {
                            phase: if stage == 2 {
                                "registering"
                            } else {
                                "extracting"
                            }
                            .into(),
                            percent: pct,
                            stage_index: stage,
                            headline: headline.into(),
                            detail: detail.into(),
                            files_done,
                            total_files: 2400,
                            speed_mbps: speed,
                            eta_seconds: eta,
                            elapsed_seconds: started.elapsed().as_secs_f64(),
                            auto_launching: false,
                            error: None,
                        },
                    );
                    std::thread::sleep(Duration::from_millis(420));
                }
                let _ = app_emit.emit(
                    PROGRESS_EVENT,
                    ProgressPayload {
                        phase: "done".into(),
                        percent: 100.0,
                        stage_index: 3,
                        headline: "Capsio 已准备就绪".into(),
                        detail: options.install_dir.clone(),
                        files_done: 2400,
                        total_files: 2400,
                        speed_mbps: 0.0,
                        eta_seconds: 0,
                        elapsed_seconds: started.elapsed().as_secs_f64(),
                        auto_launching: false,
                        error: None,
                    },
                );
                Ok(())
            }
        };

        if let Err(err) = res {
            let _ = app.emit(
                PROGRESS_EVENT,
                ProgressPayload {
                    phase: "error".into(),
                    percent: 0.0,
                    stage_index: 0,
                    headline: "安装未完成".into(),
                    detail: err.clone(),
                    files_done: 0,
                    total_files: 0,
                    speed_mbps: 0.0,
                    eta_seconds: 0,
                    elapsed_seconds: 0.0,
                    auto_launching: false,
                    error: Some(err),
                },
            );
        } else if options.launch_after && !preview_mode && manifest.is_some() {
            // Brief ceremony beat so the user witnesses the 100% completion ring before Capsio opens.
            std::thread::sleep(Duration::from_millis(1150));
            let target = PathBuf::from(options.install_dir.trim());
            if win::launch_app(&target).is_ok() {
                app.exit(0);
            }
        }

        if let Some(st) = app.try_state::<InstallerState>() {
            if let Ok(mut busy) = st.busy.lock() {
                *busy = false;
            }
        }
    });

    Ok(())
}

#[tauri::command]
fn start_uninstall(app: tauri::AppHandle, state: State<'_, InstallerState>) -> Result<(), String> {
    {
        let mut busy = state.busy.lock().map_err(|e| e.to_string())?;
        if *busy {
            return Err("卸载正在进行中。".into());
        }
        *busy = true;
    }
    let dir = state
        .uninstall_dir
        .clone()
        .or_else(|| state.exe_path.parent().map(Path::to_path_buf))
        .ok_or("无法定位 Capsio 安装目录。")?;
    let exe_path = state.exe_path.clone();
    let preview = state.preview_mode;

    std::thread::spawn(move || {
        let started = Instant::now();
        let _ = app.emit(
            PROGRESS_EVENT,
            ProgressPayload {
                phase: "extracting".into(),
                percent: 45.0,
                stage_index: 1,
                headline: "正在移除程序文件".into(),
                detail: "保留研究数据 CapsioData，清理程序与内置引擎…".into(),
                files_done: 0,
                total_files: 0,
                speed_mbps: 0.0,
                eta_seconds: 1,
                elapsed_seconds: started.elapsed().as_secs_f64(),
                auto_launching: false,
                error: None,
            },
        );
        let res = if preview {
            std::thread::sleep(Duration::from_millis(800));
            Ok(())
        } else {
            win::perform_uninstall(&dir)
        };
        match res {
            Ok(()) => {
                let _ = app.emit(
                    PROGRESS_EVENT,
                    ProgressPayload {
                        phase: "done".into(),
                        percent: 100.0,
                        stage_index: 3,
                        headline: "已卸载 Capsio".into(),
                        detail: "您的研究数据（CapsioData）已安全保留。".into(),
                        files_done: 0,
                        total_files: 0,
                        speed_mbps: 0.0,
                        eta_seconds: 0,
                        elapsed_seconds: started.elapsed().as_secs_f64(),
                        auto_launching: false,
                        error: None,
                    },
                );
                if !preview {
                    win::schedule_self_delete(&exe_path, &dir);
                }
            }
            Err(err) => {
                let _ = app.emit(
                    PROGRESS_EVENT,
                    ProgressPayload {
                        phase: "error".into(),
                        percent: 0.0,
                        stage_index: 0,
                        headline: "卸载失败".into(),
                        detail: err.clone(),
                        files_done: 0,
                        total_files: 0,
                        speed_mbps: 0.0,
                        eta_seconds: 0,
                        elapsed_seconds: 0.0,
                        auto_launching: false,
                        error: Some(err),
                    },
                );
            }
        }
        if let Some(st) = app.try_state::<InstallerState>() {
            if let Ok(mut busy) = st.busy.lock() {
                *busy = false;
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn launch_capsio(
    app: tauri::AppHandle,
    state: State<'_, InstallerState>,
    install_dir: String,
) -> Result<(), String> {
    if !state.preview_mode {
        win::launch_app(Path::new(install_dir.trim()))?;
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn window_minimize(window: tauri::WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn window_close(app: tauri::AppHandle) {
    app.exit(0);
}

fn parse_flag_value(args: &[String], flag: &str) -> Option<String> {
    for (i, arg) in args.iter().enumerate() {
        if let Some(val) = arg.strip_prefix(&format!("{flag}=")) {
            return Some(val.to_string());
        }
        if arg == flag {
            return args.get(i + 1).cloned();
        }
    }
    None
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // Headless CLI packer: `capsio-installer --pack <stub> <payload-dir> <out-exe> --version <ver>`
    if args.iter().any(|a| a == "--pack") {
        let positional: Vec<&String> = args
            .iter()
            .skip(1)
            .filter(|a| !a.starts_with("--"))
            .collect();
        let version = parse_flag_value(&args, "--version")
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
        let level: i32 = parse_flag_value(&args, "--level")
            .and_then(|s| s.parse().ok())
            .unwrap_or(11);
        // Collect the 3 paths right after `--pack`
        let pack_pos = args.iter().position(|a| a == "--pack").unwrap();
        let stub = args.get(pack_pos + 1).map(PathBuf::from);
        let src = args.get(pack_pos + 2).map(PathBuf::from);
        let out = args.get(pack_pos + 3).map(PathBuf::from);
        let (Some(stub), Some(src), Some(out)) = (stub, src, out) else {
            eprintln!("Usage: capsio-installer --pack <stub.exe> <payload-dir> <out.exe> [--version <ver>] [--level <1..19>] (got {} args)", positional.len());
            std::process::exit(2);
        };
        match sfx::pack_installer(&stub, &src, &out, &version, level) {
            Ok(manifest) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&manifest).unwrap_or_default()
                );
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("Pack failed: {err}");
                std::process::exit(1);
            }
        }
    }

    let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from(&args[0]));
    let manifest = sfx::read_manifest(&exe_path).unwrap_or(None);
    let preview_mode = args.iter().any(|a| a == "--preview");
    let exe_is_uninstaller = exe_path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().starts_with("uninstall"));
    let uninstall_mode =
        args.iter().any(|a| a == "--uninstall") || (exe_is_uninstaller && manifest.is_none());

    // Silent CLI mode (`/S`, optional `/D=<dir>` or `_?=<dir>`) for CI smoke checks & automation.
    let silent = args.iter().any(|a| a.eq_ignore_ascii_case("/S"));
    if silent {
        if uninstall_mode {
            let dir = args
                .iter()
                .find_map(|a| a.strip_prefix("_?="))
                .map(PathBuf::from)
                .or_else(|| exe_path.parent().map(Path::to_path_buf))
                .unwrap_or_else(win::default_install_dir);
            match win::perform_uninstall(&dir) {
                Ok(()) => {
                    win::schedule_self_delete(&exe_path, &dir);
                    std::process::exit(0);
                }
                Err(err) => {
                    eprintln!("Silent uninstall failed: {err}");
                    std::process::exit(1);
                }
            }
        } else {
            let Some(m) = manifest else {
                eprintln!("No embedded installer payload found.");
                std::process::exit(1);
            };
            let target = args
                .iter()
                .find_map(|a| a.strip_prefix("/D=").or_else(|| a.strip_prefix("/d=")))
                .map(PathBuf::from)
                .or_else(|| win::detect_existing_install().map(|(d, _)| d))
                .unwrap_or_else(win::default_install_dir);
            let opts = InstallOptions {
                install_dir: target.to_string_lossy().into_owned(),
                desktop_shortcut: true,
                start_menu_shortcut: true,
                launch_after: false,
            };
            match run_install_blocking(&exe_path, &m, &opts, |_| {}) {
                Ok(()) => std::process::exit(0),
                Err(err) => {
                    eprintln!("Silent install failed: {err}");
                    std::process::exit(1);
                }
            }
        }
    }

    let uninstall_dir = args
        .iter()
        .find_map(|a| a.strip_prefix("_?="))
        .map(PathBuf::from)
        .or_else(|| exe_path.parent().map(Path::to_path_buf));

    let state = InstallerState {
        exe_path,
        manifest,
        preview_mode,
        uninstall_mode,
        uninstall_dir,
        busy: Mutex::new(false),
    };

    tauri::Builder::default()
        .manage(state)
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                win::style_obsidian_window(&window);
                if app.state::<InstallerState>().uninstall_mode {
                    let _ = window.set_title("卸载 Capsio");
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_installer_info,
            pick_directory,
            check_disk_space,
            start_install,
            start_uninstall,
            launch_capsio,
            window_minimize,
            window_close,
        ])
        .run(tauri::generate_context!())
        .expect("failed to launch Capsio installer");
}
