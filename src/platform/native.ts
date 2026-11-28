/**
 * What the rest of the app needs from Tauri itself: whether it is running as the desktop app,
 * the events the Rust side sends, and the window. Commands go through the platform module for
 * their area, never through `invoke` elsewhere.
 */
export { isTauri } from '@tauri-apps/api/core';
export { listen } from '@tauri-apps/api/event';
export { getCurrentWindow } from '@tauri-apps/api/window';
