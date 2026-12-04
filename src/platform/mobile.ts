/**
 * Platform boundary for Capsio Mobile (Android Tauri 2 shell + browser preview fallback).
 * Only files inside `src/platform/` talk to `@tauri-apps/*`.
 */
import { invoke, isTauri } from '@tauri-apps/api/core';

export type MobileAuthSession = {
  clientId: string;
  endpoint: string;
  authenticated: boolean;
  userId: string | null;
  phone: string | null;
  name: string | null;
};

export type MobileUserProfile = {
  id: string;
  phone: string;
  name: string;
  hasPassword: boolean;
};

export type MobileCloudProject = {
  id: string;
  name: string;
  role: string;
  ownerId: string | null;
  color: string | null;
  description: string | null;
  changeSeq: number;
  cursor: number;
  updatedAt: string | null;
  syncedAt: string | null;
};

export type MobileReadingProgress = {
  page: number;
  ratio: number;
  mode: 'original' | 'translation' | string;
  updatedAt: number;
};

export type MobilePaper = {
  projectId: string;
  path: string;
  folder: string;
  filename: string;
  fingerprint: string;
  sizeBytes: number;
  title: string;
  authors: string[];
  year: string | null;
  venue: string | null;
  doi: string | null;
  hasTranslation: boolean;
  translationSizeBytes: number | null;
  hasNote: boolean;
  cachedOriginal: boolean;
  cachedTranslation: boolean;
  pinned: boolean;
  highlightCount: number;
  updatedAt: string | null;
  progress: MobileReadingProgress | null;
};

export type MobileDocSummary = {
  projectId: string;
  path: string;
  id: string;
  title: string;
  revision: number;
  sizeBytes: number;
  updatedAt: string | null;
};

export type MobileNote = {
  projectId: string;
  pdfPath: string;
  notePath: string;
  content: string;
  revision: number;
  syncState?: 'synced' | 'pending' | 'conflict' | string;
};

export type MobileDocument = {
  projectId: string;
  path: string;
  title: string;
  revision: number;
  content: Record<string, unknown>;
  syncState?: 'synced' | 'pending' | 'conflict' | string;
};

export type MobileSyncSummary = {
  projects: number;
  entitiesPulled: number;
  metadataCached: number;
  outboxPushed?: number;
  outboxConflicts?: number;
  syncedAt: string;
  errors: string[];
};

export type MobileOutboxItem = {
  id: number;
  projectId: string;
  domain: string;
  path: string;
  contentType: string;
  baseRevision: number;
  status: 'pending' | 'conflict' | string;
  lastError: string | null;
  attempts: number;
  updatedAt: number;
  localPreview: string;
  remotePreview: string | null;
};

export type MobileOutboxFlushSummary = {
  pushed: number;
  merged: number;
  conflicts: number;
  remaining: number;
  errors: string[];
};

export type MobileConflictStrategy = 'keep_local' | 'keep_remote' | 'keep_both';

export type MobilePendingShare = {
  kind: 'pdf' | 'text' | string;
  fileId?: string | null;
  filename?: string | null;
  sizeBytes?: number | null;
  text?: string | null;
  subject?: string | null;
  extractedUrl?: string | null;
  createdAt?: number | null;
};

export type MobileCacheStats = {
  totalBytes: number;
  pinnedBytes: number;
  itemCount: number;
  limitBytes: number;
};

export type MobileOfficialModel = {
  id: string;
  name: string;
  available: boolean;
  tier?: string | null;
};

export type MobileModelCatalog = {
  models: MobileOfficialModel[];
  defaultModel: string | null;
};

export type MobileChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export type MobileChatReply = {
  model: string;
  content: string;
};

export type MobileUploadOutcome = {
  projectId: string;
  path: string;
  fingerprint: string;
  revision: number;
  sourceUrl?: string | null;
  syncState?: 'synced' | 'pending' | 'conflict' | string;
};

export interface MobileBackend {
  session(): Promise<MobileAuthSession>;
  setEndpoint(endpoint: string): Promise<MobileAuthSession>;
  sendCode(phone: string): Promise<void>;
  signInCode(phone: string, code: string): Promise<MobileAuthSession>;
  signInPassword(phone: string, password: string): Promise<MobileAuthSession>;
  register(phone: string, code: string, password: string): Promise<MobileAuthSession>;
  resetPassword(phone: string, code: string, password: string): Promise<MobileAuthSession>;
  signOut(): Promise<MobileAuthSession>;
  profile(): Promise<MobileUserProfile>;
  syncAll(): Promise<MobileSyncSummary>;
  syncProject(projectId: string): Promise<MobileSyncSummary>;
  projects(): Promise<MobileCloudProject[]>;
  papers(projectId: string): Promise<MobilePaper[]>;
  docs(projectId: string): Promise<MobileDocSummary[]>;
  pdf(projectId: string, path: string, translation: boolean, pin?: boolean): Promise<Uint8Array>;
  setPaperPinned(projectId: string, path: string, pinned: boolean): Promise<void>;
  saveProgress(
    projectId: string,
    path: string,
    page: number,
    ratio: number,
    mode: 'original' | 'translation',
  ): Promise<void>;
  readNote(projectId: string, path: string): Promise<MobileNote>;
  saveNote(projectId: string, path: string, content: string): Promise<MobileNote>;
  readRecord(projectId: string, fingerprint: string): Promise<Record<string, unknown>>;
  saveRecord(
    projectId: string,
    fingerprint: string,
    record: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  readDoc(projectId: string, path: string): Promise<MobileDocument>;
  saveDoc(
    projectId: string,
    path: string,
    content: Record<string, unknown>,
  ): Promise<MobileDocument>;
  uploadPdf(
    projectId: string,
    folder: string,
    filename: string,
    bytes: ArrayBuffer,
  ): Promise<MobileUploadOutcome>;
  cacheStats(): Promise<MobileCacheStats>;
  clearCache(keepPinned: boolean): Promise<MobileCacheStats>;
  listModels(): Promise<MobileModelCatalog>;
  askAI(model: string, messages: MobileChatMessage[], maxTokens?: number): Promise<MobileChatReply>;
  outbox(): Promise<MobileOutboxItem[]>;
  flushOutbox(): Promise<MobileOutboxFlushSummary>;
  resolveConflict(
    outboxId: number,
    strategy: MobileConflictStrategy,
  ): Promise<MobileOutboxFlushSummary>;
  importPaperUrl(
    projectId: string,
    folder: string,
    rawInput: string,
    titleHint?: string,
  ): Promise<MobileUploadOutcome>;
  takePendingShare(): Promise<MobilePendingShare | null>;
  dismissPendingShare(): Promise<void>;
  importSharedPdf(
    projectId: string,
    folder: string,
    fileId: string,
    filename: string,
  ): Promise<MobileUploadOutcome>;
}

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    return Promise.reject(new Error('请在 Capsio Android 应用中使用云端同步功能。'));
  }
  return invoke<T>(command, args);
}

export const nativeMobile: MobileBackend = {
  session: () => call('mobile_session'),
  setEndpoint: (endpoint) => call('mobile_set_endpoint', { endpoint }),
  sendCode: (phone) => call('mobile_send_code', { phone }),
  signInCode: (phone, code) => call('mobile_sign_in_code', { phone, code }),
  signInPassword: (phone, password) => call('mobile_sign_in_password', { phone, password }),
  register: (phone, code, password) => call('mobile_register', { phone, code, password }),
  resetPassword: (phone, code, password) =>
    call('mobile_reset_password', { phone, code, password }),
  signOut: () => call('mobile_sign_out'),
  profile: () => call('mobile_profile'),
  syncAll: () => call('mobile_sync_all'),
  syncProject: (projectId) => call('mobile_sync_project', { projectId }),
  projects: () => call('mobile_projects'),
  papers: (projectId) => call('mobile_papers', { projectId }),
  docs: (projectId) => call('mobile_docs', { projectId }),
  pdf: async (projectId, path, translation, pin = false) =>
    new Uint8Array(await call<ArrayBuffer>('mobile_pdf', { projectId, path, translation, pin })),
  setPaperPinned: (projectId, path, pinned) =>
    call('mobile_set_paper_pinned', { projectId, path, pinned }),
  saveProgress: (projectId, path, page, ratio, mode) =>
    call('mobile_save_progress', { projectId, path, page, ratio, mode }),
  readNote: (projectId, path) => call('mobile_read_note', { projectId, path }),
  saveNote: (projectId, path, content) => call('mobile_save_note', { projectId, path, content }),
  readRecord: (projectId, fingerprint) => call('mobile_read_record', { projectId, fingerprint }),
  saveRecord: (projectId, fingerprint, record) =>
    call('mobile_save_record', { projectId, fingerprint, record }),
  readDoc: (projectId, path) => call('mobile_read_doc', { projectId, path }),
  saveDoc: (projectId, path, content) => call('mobile_save_doc', { projectId, path, content }),
  uploadPdf: (projectId, folder, filename, bytes) => {
    if (!isTauri()) {
      return Promise.reject(new Error('请在 Capsio Android 应用中上传论文。'));
    }
    const meta = JSON.stringify({ projectId, folder, filename }).replace(
      /[\u007f-\uffff]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    return invoke<MobileUploadOutcome>('mobile_upload_pdf', bytes, {
      headers: { 'x-capsio-upload': meta },
    });
  },
  cacheStats: () => call('mobile_cache_stats'),
  clearCache: (keepPinned) => call('mobile_clear_cache', { keepPinned }),
  listModels: () => call('mobile_list_models'),
  askAI: (model, messages, maxTokens) =>
    call('mobile_ask_ai', { model, messages, maxTokens: maxTokens ?? null }),
  outbox: () => call('mobile_outbox'),
  flushOutbox: () => call('mobile_flush_outbox'),
  resolveConflict: (outboxId, strategy) => call('mobile_resolve_conflict', { outboxId, strategy }),
  importPaperUrl: (projectId, folder, rawInput, titleHint) =>
    call('mobile_import_paper_url', {
      projectId,
      folder,
      rawInput,
      titleHint: titleHint ?? null,
    }),
  takePendingShare: () => call('mobile_take_pending_share'),
  dismissPendingShare: () => call('mobile_dismiss_pending_share'),
  importSharedPdf: (projectId, folder, fileId, filename) =>
    call('mobile_import_shared_pdf', { projectId, folder, fileId, filename }),
};
