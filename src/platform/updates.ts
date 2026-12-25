import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Update } from '@tauri-apps/plugin-updater';

export type { Update };

export type RuntimeSource = 'managed' | 'bundled' | 'dev' | 'missing';

export type RuntimeItemStatus = {
  id: 'codex' | 'babeldoc' | 'yita' | 'tectonic-cache' | string;
  label: string;
  source: RuntimeSource;
  installedVersion: string | null;
  installedStamp: string | null;
  remoteVersion: string | null;
  remoteStamp: string | null;
  remoteSizeBytes: number | null;
  updateAvailable: boolean;
  missing: boolean;
  optional?: boolean;
};

export type RuntimesReport = {
  target: string;
  manifestUrl: string;
  runtimesDir: string | null;
  remoteChecked: boolean;
  remoteError: string | null;
  items: RuntimeItemStatus[];
};

export type RuntimeSyncResult = {
  updated: string[];
  skipped: string[];
  report: RuntimesReport;
};

export type RuntimeProgressEvent = {
  id: string;
  label: string;
  phase: 'downloading' | 'verifying' | 'extracting' | 'ready' | 'error';
  version: string;
  received: number;
  total: number | null;
  error: string | null;
};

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

/** Reports installed/remote status of Capsio's decoupled heavy runtime engines. */
export const getRuntimesStatus = (checkRemote = false) =>
  invoke<RuntimesReport>('runtimes_status', { checkRemote });

/** Downloads, SHA-256 verifies, and atomically swaps missing or outdated runtime engines. */
export const syncRuntimes = (ids?: string[]) =>
  invoke<RuntimeSyncResult>('runtimes_sync', { ids: ids ?? null });

/** Subscribes to live component download/verify/extract progress events. */
export const onRuntimeProgress = (handler: (event: RuntimeProgressEvent) => void) =>
  listen<RuntimeProgressEvent>('capsio-runtime-progress', (event) => handler(event.payload));

/** The app from before the rename to Capsio, where it is still installed. */
export type RenamedApp = { path: string; dataInside: boolean };

export const findRenamedApp = () => invoke<RenamedApp | null>('renamed_app');

/** Opens the old app's uninstaller on Windows, or moves it to the Trash on macOS. */
export const uninstallRenamedApp = () => invoke<'opened' | 'trashed'>('uninstall_renamed_app');
