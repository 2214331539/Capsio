//! Native Windows integration: DWM rounded obsidian frame, disk space, HKCU Uninstall &
//! Tauri-updater registry compatibility, COM `.lnk` shortcuts, safe process stop, and
//! data-preserving uninstall.

use std::{
    fs,
    path::{Path, PathBuf},
};

#[cfg(windows)]
use std::ffi::OsStr;
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const UNINST_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Capsio";
const MANU_SUBKEY: &str = r"Software\capsio\Capsio";

#[cfg(windows)]
fn to_wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// Applies native Windows 11 rounded corners and subtle warm-obsidian border tint.
#[cfg(windows)]
pub fn style_obsidian_window(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };

    let Ok(hwnd_raw) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(hwnd_raw.0);
    unsafe {
        let pref = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&pref as *const _) as *const std::ffi::c_void,
            std::mem::size_of_val(&pref) as u32,
        );
        // Subtle warm obsidian border color (COLORREF is 0x00BBGGRR -> #2E2A26).
        let border_color: u32 = 0x0026_2A2E;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            (&border_color as *const _) as *const std::ffi::c_void,
            std::mem::size_of_val(&border_color) as u32,
        );
    }
}

#[cfg(not(windows))]
pub fn style_obsidian_window(_window: &tauri::WebviewWindow) {}

/// Returns available free bytes on the volume containing `path` (or its nearest existing ancestor).
#[cfg(windows)]
pub fn free_disk_space(path: &Path) -> u64 {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let mut probe = path.to_path_buf();
    while !probe.exists() {
        let Some(parent) = probe.parent() else {
            break;
        };
        if parent == probe {
            break;
        }
        probe = parent.to_path_buf();
    }
    let wide = to_wide(probe.as_os_str());
    let mut free_avail: u64 = 0;
    unsafe {
        if GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free_avail), None, None).is_ok() {
            return free_avail;
        }
    }
    0
}

#[cfg(not(windows))]
pub fn free_disk_space(_path: &Path) -> u64 {
    0
}

/// Default per-user installation path (`%LOCALAPPDATA%\Capsio`).
pub fn default_install_dir() -> PathBuf {
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(local).join("Capsio");
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join("Capsio");
    }
    PathBuf::from(r"C:\Capsio")
}

#[cfg(windows)]
fn read_hkcu_string(subkey: &str, value_name: &str) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
        REG_VALUE_TYPE,
    };

    let sub_w = to_wide(OsStr::new(subkey));
    let val_w = to_wide(OsStr::new(value_name));
    let mut hkey = HKEY::default();
    unsafe {
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(sub_w.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return None;
        }
        let mut kind = REG_VALUE_TYPE::default();
        let mut size: u32 = 0;
        let query_len = RegQueryValueExW(
            hkey,
            if value_name.is_empty() {
                PCWSTR::null()
            } else {
                PCWSTR(val_w.as_ptr())
            },
            None,
            Some(&mut kind),
            None,
            Some(&mut size),
        );
        if query_len.is_err() || kind != REG_SZ || size < 2 {
            let _ = RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (size as usize) / 2];
        let res = RegQueryValueExW(
            hkey,
            if value_name.is_empty() {
                PCWSTR::null()
            } else {
                PCWSTR(val_w.as_ptr())
            },
            None,
            Some(&mut kind),
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut size),
        );
        let _ = RegCloseKey(hkey);
        if res.is_err() {
            return None;
        }
        while buf.last() == Some(&0) {
            buf.pop();
        }
        let text = String::from_utf16_lossy(&buf)
            .trim()
            .trim_matches('"')
            .to_string();
        (!text.is_empty()).then_some(text)
    }
}

/// Finds an existing Capsio installation directory from the Tauri/NSIS HKCU registry entries.
#[cfg(windows)]
pub fn detect_existing_install() -> Option<(PathBuf, Option<String>)> {
    let dir = read_hkcu_string(MANU_SUBKEY, "")
        .or_else(|| read_hkcu_string(UNINST_SUBKEY, "InstallLocation"))
        .map(PathBuf::from)?;
    if !dir.join("capsio.exe").is_file() && !dir.join("CapsioData").is_dir() {
        return None;
    }
    let version = read_hkcu_string(UNINST_SUBKEY, "DisplayVersion");
    Some((dir, version))
}

#[cfg(not(windows))]
pub fn detect_existing_install() -> Option<(PathBuf, Option<String>)> {
    None
}

/// Writes the exact HKCU registry keys that Windows Settings -> Installed Apps and
/// Tauri's silent NSIS in-app updater expect.
#[cfg(windows)]
pub fn register_installation(
    install_dir: &Path,
    version: &str,
    uncompressed_bytes: u64,
) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    fn set_sz(hkey: HKEY, name: &str, value: &str) -> Result<(), String> {
        let name_w = to_wide(OsStr::new(name));
        let val_w = to_wide(OsStr::new(value));
        let bytes =
            unsafe { std::slice::from_raw_parts(val_w.as_ptr() as *const u8, val_w.len() * 2) };
        unsafe {
            RegSetValueExW(
                hkey,
                if name.is_empty() {
                    PCWSTR::null()
                } else {
                    PCWSTR(name_w.as_ptr())
                },
                Some(0),
                REG_SZ,
                Some(bytes),
            )
            .ok()
            .map_err(|e| format!("写入注册表 {name} 失败：{e}"))
        }
    }

    fn set_dword(hkey: HKEY, name: &str, value: u32) -> Result<(), String> {
        let name_w = to_wide(OsStr::new(name));
        let bytes = value.to_le_bytes();
        unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(name_w.as_ptr()),
                Some(0),
                REG_DWORD,
                Some(&bytes),
            )
            .ok()
            .map_err(|e| format!("写入注册表 {name} 失败：{e}"))
        }
    }

    fn create_key(subkey: &str) -> Result<HKEY, String> {
        let sub_w = to_wide(OsStr::new(subkey));
        let mut hkey = HKEY::default();
        unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(sub_w.as_ptr()),
                Some(0),
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            )
            .ok()
            .map_err(|e| format!("创建注册表项 {subkey} 失败：{e}"))?;
        }
        Ok(hkey)
    }

    let dir_str = install_dir.to_string_lossy().into_owned();
    let exe_str = install_dir
        .join("capsio.exe")
        .to_string_lossy()
        .into_owned();
    let uninst_str = install_dir
        .join("uninstall.exe")
        .to_string_lossy()
        .into_owned();
    let estimated_kb = (uncompressed_bytes / 1024).min(u32::MAX as u64) as u32;

    let manu = create_key(MANU_SUBKEY)?;
    let r1 = set_sz(manu, "", &dir_str);
    unsafe {
        let _ = RegCloseKey(manu);
    }
    r1?;

    let uninst = create_key(UNINST_SUBKEY)?;
    let r2 = (|| {
        set_sz(uninst, "CurrentUser", "1")?;
        set_sz(uninst, "MainBinaryName", "capsio.exe")?;
        set_sz(uninst, "DisplayName", "Capsio")?;
        set_sz(uninst, "DisplayIcon", &format!("\"{exe_str}\""))?;
        set_sz(uninst, "DisplayVersion", version)?;
        set_sz(uninst, "Publisher", "capsio")?;
        set_sz(uninst, "InstallLocation", &format!("\"{dir_str}\""))?;
        set_sz(uninst, "UninstallString", &format!("\"{uninst_str}\""))?;
        set_sz(uninst, "URLInfoAbout", "https://capsio.cloud")?;
        set_sz(uninst, "URLUpdateInfo", "https://capsio.cloud")?;
        set_sz(uninst, "HelpLink", "https://capsio.cloud")?;
        set_dword(uninst, "NoModify", 1)?;
        set_dword(uninst, "NoRepair", 1)?;
        set_dword(uninst, "EstimatedSize", estimated_kb)?;
        Ok(())
    })();
    unsafe {
        let _ = RegCloseKey(uninst);
    }
    r2
}

#[cfg(not(windows))]
pub fn register_installation(_: &Path, _: &str, _: u64) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
pub fn unregister_installation() {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{RegDeleteTreeW, HKEY_CURRENT_USER};

    for key in [UNINST_SUBKEY, MANU_SUBKEY] {
        let w = to_wide(OsStr::new(key));
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(w.as_ptr()));
        }
    }
}

#[cfg(not(windows))]
pub fn unregister_installation() {}

#[cfg(windows)]
fn desktop_dir() -> Option<PathBuf> {
    use windows::Win32::UI::Shell::{FOLDERID_Desktop, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let raw = SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None).ok()?;
        let s = raw.to_string().ok()?;
        windows::Win32::System::Com::CoTaskMemFree(Some(raw.0 as *const _));
        Some(PathBuf::from(s))
    }
}

#[cfg(windows)]
fn start_menu_programs_dir() -> Option<PathBuf> {
    use windows::Win32::UI::Shell::{FOLDERID_Programs, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let raw = SHGetKnownFolderPath(&FOLDERID_Programs, KF_FLAG_DEFAULT, None).ok()?;
        let s = raw.to_string().ok()?;
        windows::Win32::System::Com::CoTaskMemFree(Some(raw.0 as *const _));
        Some(PathBuf::from(s))
    }
}

/// Creates a standard Windows `.lnk` shortcut via native Shell COM (`IShellLinkW` + `IPersistFile`).
#[cfg(windows)]
fn create_lnk(
    link_path: &Path,
    target_exe: &Path,
    work_dir: &Path,
    description: &str,
) -> Result<(), String> {
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    if let Some(parent) = link_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = hr.is_ok();
        let res = (|| -> Result<(), String> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("初始化快捷方式组件失败：{e}"))?;
            let target_w = to_wide(target_exe.as_os_str());
            let dir_w = to_wide(work_dir.as_os_str());
            let desc_w = to_wide(OsStr::new(description));
            link.SetPath(PCWSTR(target_w.as_ptr()))
                .map_err(|e| e.to_string())?;
            link.SetWorkingDirectory(PCWSTR(dir_w.as_ptr()))
                .map_err(|e| e.to_string())?;
            link.SetDescription(PCWSTR(desc_w.as_ptr()))
                .map_err(|e| e.to_string())?;
            link.SetIconLocation(PCWSTR(target_w.as_ptr()), 0)
                .map_err(|e| e.to_string())?;
            let file: IPersistFile = link.cast().map_err(|e| e.to_string())?;
            let link_w = to_wide(link_path.as_os_str());
            file.Save(PCWSTR(link_w.as_ptr()), true)
                .map_err(|e| format!("保存快捷方式失败 {}：{e}", link_path.display()))?;
            Ok(())
        })();
        if should_uninit {
            CoUninitialize();
        }
        res
    }
}

#[cfg(windows)]
pub fn create_shortcuts(
    install_dir: &Path,
    create_desktop: bool,
    create_start_menu: bool,
) -> Result<(), String> {
    let exe = install_dir.join("capsio.exe");
    if create_desktop {
        if let Some(desktop) = desktop_dir() {
            create_lnk(
                &desktop.join("Capsio.lnk"),
                &exe,
                install_dir,
                "Capsio — 一个入口，贯穿科研全过程",
            )?;
        }
    }
    if create_start_menu {
        if let Some(programs) = start_menu_programs_dir() {
            create_lnk(
                &programs.join("Capsio.lnk"),
                &exe,
                install_dir,
                "Capsio — 一个入口，贯穿科研全过程",
            )?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn create_shortcuts(_: &Path, _: bool, _: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
pub fn remove_shortcuts() {
    if let Some(desktop) = desktop_dir() {
        let _ = fs::remove_file(desktop.join("Capsio.lnk"));
    }
    if let Some(programs) = start_menu_programs_dir() {
        let _ = fs::remove_file(programs.join("Capsio.lnk"));
        let _ = fs::remove_dir_all(programs.join("Capsio"));
    }
}

#[cfg(not(windows))]
pub fn remove_shortcuts() {}

/// Gracefully closes running Capsio processes living inside `install_dir` (skipping self)
/// by sending `WM_CLOSE` to their top-level windows and waiting up to 2.5 s before falling
/// back to `TerminateProcess`, so upgrade / uninstall preserves state and avoids file locks.
#[cfg(windows)]
pub fn stop_running_in(install_dir: &Path) {
    use std::collections::HashSet;
    use std::time::{Duration, Instant};
    use windows::core::{BOOL, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, WAIT_OBJECT_0, WPARAM};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, PostMessageW, WM_CLOSE,
    };

    unsafe extern "system" fn send_close_to_pids(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let pids = &*(lparam.0 as *const HashSet<u32>);
        let mut win_pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
        if pids.contains(&win_pid) {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        BOOL(1)
    }

    let target_prefix = install_dir
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    let self_pid = std::process::id();

    let mut matched: Vec<(u32, HANDLE)> = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                if pid != 0 && pid != self_pid {
                    if let Ok(handle) = OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                        false,
                        pid,
                    ) {
                        let mut buf = vec![0u16; 1024];
                        let mut len = buf.len() as u32;
                        let belongs = QueryFullProcessImageNameW(
                            handle,
                            PROCESS_NAME_WIN32,
                            PWSTR(buf.as_mut_ptr()),
                            &mut len,
                        )
                        .is_ok()
                            && String::from_utf16_lossy(&buf[..len as usize])
                                .replace('/', "\\")
                                .to_ascii_lowercase()
                                .starts_with(&format!("{target_prefix}\\"));
                        if belongs {
                            matched.push((pid, handle));
                        } else {
                            let _ = CloseHandle(handle);
                        }
                    }
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);

        if matched.is_empty() {
            return;
        }

        // 1. Ask all matching GUI windows to close cleanly.
        let pid_set: HashSet<u32> = matched.iter().map(|(pid, _)| *pid).collect();
        let _ = EnumWindows(
            Some(send_close_to_pids),
            LPARAM((&pid_set as *const HashSet<u32>) as isize),
        );

        // 2. Wait up to 2.5 s for graceful shutdown before force-terminating survivors.
        let deadline = Instant::now() + Duration::from_millis(2500);
        while Instant::now() < deadline {
            let any_alive = matched
                .iter()
                .any(|(_, handle)| WaitForSingleObject(*handle, 0) != WAIT_OBJECT_0);
            if !any_alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        // 3. Force-terminate any remaining helper/background processes holding file locks.
        for (_, handle) in matched {
            if WaitForSingleObject(handle, 0) != WAIT_OBJECT_0 {
                let _ = TerminateProcess(handle, 0);
                let _ = WaitForSingleObject(handle, 2000);
            }
            let _ = CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
pub fn stop_running_in(_: &Path) {}

/// Removes obsolete pre-`engines/` directories when upgrading from `0.6.0-alpha.8` or earlier,
/// strictly leaving `CapsioData/` and `capsio-storage.json` untouched.
pub fn cleanup_legacy_layout(install_dir: &Path) {
    for legacy_dir in ["yita", "babeldoc", "codex", "tectonic-cache"] {
        let p = install_dir.join(legacy_dir);
        if p.is_dir() {
            let _ = fs::remove_dir_all(&p);
        }
    }
    let old_lock = install_dir.join(".scientify-storage.lock");
    if old_lock.is_file() {
        let _ = fs::remove_file(old_lock);
    }
}

/// Removes ONLY Capsio application binaries, engines, and licenses from `install_dir`.
/// NEVER deletes `CapsioData/`, `capsio-storage.json`, or any user-owned files in `install_dir`.
pub fn remove_app_files(install_dir: &Path) {
    for file in [
        "capsio.exe",
        "tectonic.exe",
        ".capsio-storage.lock",
        ".scientify-storage.lock",
    ] {
        let p = install_dir.join(file);
        if p.is_file() {
            let _ = fs::remove_file(&p);
        }
    }
    for dir in [
        "engines",
        "licenses",
        "yita",
        "babeldoc",
        "codex",
        "tectonic-cache",
    ] {
        let p = install_dir.join(dir);
        if p.is_dir() {
            let _ = fs::remove_dir_all(&p);
        }
    }
}

/// Removes ONLY Capsio application binaries, engines, licenses, shortcuts, and registry keys.
/// NEVER deletes `CapsioData/`, `capsio-storage.json`, or any user-owned files in `install_dir`.
pub fn perform_uninstall(install_dir: &Path) -> Result<(), String> {
    stop_running_in(install_dir);
    remove_app_files(install_dir);
    remove_shortcuts();
    unregister_installation();
    Ok(())
}

/// Launches `<install_dir>\capsio.exe` detached.
#[cfg(windows)]
pub fn launch_app(install_dir: &Path) -> Result<(), String> {
    let exe = install_dir.join("capsio.exe");
    if !exe.is_file() {
        return Err(format!("找不到主程序：{}", exe.display()));
    }
    std::process::Command::new(&exe)
        .current_dir(install_dir)
        .spawn()
        .map_err(|e| format!("启动 Capsio 失败：{e}"))?;
    Ok(())
}

#[cfg(not(windows))]
pub fn launch_app(_: &Path) -> Result<(), String> {
    Ok(())
}

/// Schedules deferred deletion of `uninstall.exe` (and `install_dir` ONLY if empty) after exit.
/// Passes paths strictly via environment variables with `-LiteralPath` so special characters
/// (`&`, `%`, spaces, `[brackets]`, CJK) are handled safely with zero shell injection surface.
#[cfg(windows)]
pub fn schedule_self_delete(uninstaller_exe: &Path, install_dir: &Path) {
    let sys_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let ps = sys_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    const SCRIPT: &str = concat!(
        "Start-Sleep -Seconds 2; ",
        "if ($env:CAPSIO_UNINST_EXE -and (Test-Path -LiteralPath $env:CAPSIO_UNINST_EXE)) { ",
        "Remove-Item -LiteralPath $env:CAPSIO_UNINST_EXE -Force -ErrorAction SilentlyContinue }; ",
        "if ($env:CAPSIO_UNINST_DIR -and (Test-Path -LiteralPath $env:CAPSIO_UNINST_DIR)) { ",
        "if (-not (Get-ChildItem -LiteralPath $env:CAPSIO_UNINST_DIR -Force -ErrorAction SilentlyContinue | Select-Object -First 1)) { ",
        "Remove-Item -LiteralPath $env:CAPSIO_UNINST_DIR -Force -ErrorAction SilentlyContinue } }"
    );
    let _ = std::process::Command::new(ps)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            SCRIPT,
        ])
        .env("CAPSIO_UNINST_EXE", uninstaller_exe)
        .env("CAPSIO_UNINST_DIR", install_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

#[cfg(not(windows))]
pub fn schedule_self_delete(_: &Path, _: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn upgrade_and_uninstall_strictly_preserve_user_data() {
        let dir = tempdir().unwrap();
        let root = dir.path();

        // Simulate a legacy 0.6.0-alpha.8 installation alongside user research data.
        fs::create_dir_all(root.join("yita")).unwrap();
        fs::create_dir_all(root.join("babeldoc")).unwrap();
        fs::create_dir_all(root.join("codex")).unwrap();
        fs::create_dir_all(root.join("tectonic-cache")).unwrap();
        fs::create_dir_all(root.join("engines/quick-translate")).unwrap();
        fs::create_dir_all(root.join("licenses")).unwrap();
        fs::create_dir_all(root.join("CapsioData/workspace")).unwrap();

        fs::write(root.join("capsio.exe"), b"main").unwrap();
        fs::write(root.join("tectonic.exe"), b"tex").unwrap();
        fs::write(root.join(".scientify-storage.lock"), b"old-lock").unwrap();
        fs::write(root.join(".capsio-storage.lock"), b"new-lock").unwrap();
        fs::write(root.join("yita/Yita.Desktop.exe"), b"legacy").unwrap();
        fs::write(
            root.join("engines/quick-translate/capsio-translate.exe"),
            b"new",
        )
        .unwrap();
        fs::write(
            root.join("CapsioData/workspace/paper.md"),
            b"important research",
        )
        .unwrap();
        fs::write(root.join("capsio-storage.json"), b"{\"mode\":\"portable\"}").unwrap();

        // 1. Upgrade cleanup removes ONLY obsolete pre-engines/ directories and legacy lock.
        cleanup_legacy_layout(root);
        assert!(!root.join("yita").exists());
        assert!(!root.join("babeldoc").exists());
        assert!(!root.join("codex").exists());
        assert!(!root.join("tectonic-cache").exists());
        assert!(!root.join(".scientify-storage.lock").exists());
        assert!(root
            .join("engines/quick-translate/capsio-translate.exe")
            .is_file());
        assert!(root.join("CapsioData/workspace/paper.md").is_file());
        assert!(root.join("capsio-storage.json").is_file());

        // 2. Uninstall removes binaries/engines/licenses but NEVER deletes CapsioData or storage config.
        remove_app_files(root);
        assert!(!root.join("capsio.exe").exists());
        assert!(!root.join("tectonic.exe").exists());
        assert!(!root.join("engines").exists());
        assert!(!root.join("licenses").exists());
        assert!(!root.join(".capsio-storage.lock").exists());
        assert_eq!(
            fs::read(root.join("CapsioData/workspace/paper.md")).unwrap(),
            b"important research"
        );
        assert_eq!(
            fs::read(root.join("capsio-storage.json")).unwrap(),
            b"{\"mode\":\"portable\"}"
        );
    }
}
