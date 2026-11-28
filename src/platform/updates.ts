import { invoke } from '@tauri-apps/api/core';
import type { Update } from '@tauri-apps/plugin-updater';

export type { Update };

/** Whether this build was made with an update feed and the key to verify what it offers. */
export const updatesConfigured = () => invoke<boolean>('updates_configured');

/** Asks the feed for a newer release than this one; null when there is none. */
export async function findUpdate(timeout: number) {
  const { check } = await import('@tauri-apps/plugin-updater');
  return check({ timeout });
}

/** Lets the app get ready for the installer, which replaces files it may hold open. */
export const prepareForUpdate = () => invoke('updates_prepare');

export async function relaunch() {
  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
}

/** The app from before the rename to Capsio, where it is still installed. */
export type RenamedApp = { path: string; dataInside: boolean };

export const findRenamedApp = () => invoke<RenamedApp | null>('renamed_app');

/** Opens the old app's uninstaller on Windows, or moves it to the Trash on macOS. */
export const uninstallRenamedApp = () => invoke<'opened' | 'trashed'>('uninstall_renamed_app');
