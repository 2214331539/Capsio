//! Host-platform primitives: credentials, data directory layout, child process
//! trees, proxy/network settings, system tray, updates, and WebView profiles.

pub(crate) mod credentials;
pub(crate) mod data_location;
pub(crate) mod local_process;
pub(crate) mod network;
pub(crate) mod runtimes;
pub(crate) mod tray;
#[cfg(unix)]
pub(crate) mod unix_process;
pub(crate) mod updates;
pub(crate) mod webview_profile;
