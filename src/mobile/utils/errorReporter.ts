/**
 * Pure-web AutoBug error capture & feedback submission for Capsio Mobile (Android).
 * Intentionally avoids `@tauri-apps/*` so `src/mobile/` preserves its platform boundary.
 */

import { storageKeys } from '../../domain/storage-keys';
import { readStorage, writeStorage } from '../../platform/storage';

export type MobileBreadcrumb = {
  timestamp: string;
  category: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
};

export type MobileRecentError = {
  timestamp: string;
  source: string;
  message: string;
  stack: string;
};

export type MobileFeedbackType = 'bug' | 'crash' | 'ux' | 'feature';

const DEFAULT_ENDPOINT = 'https://capsio.cloud';
const IGNORED = [/ResizeObserver loop/i, /^Script error\.?$/i, /AbortError/];
const MAX_BREADCRUMBS = 30;
const MAX_RECENT_ERRORS = 8;
const PER_SESSION = 20;

const sentKeys = new Set<string>();
const breadcrumbs: MobileBreadcrumb[] = [];
const recentErrors: MobileRecentError[] = [];

export function mobileErrorReportsOn(): boolean {
  return readStorage(storageKeys.errorReports) !== 'off';
}

export function setMobileErrorReports(on: boolean): void {
  writeStorage(storageKeys.errorReports, on ? 'on' : 'off');
}

export function scrubMobileText(text: string): string {
  return String(text ?? '')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'`]+/gi, '$1~')
    .replace(/(\/(?:Users|home)\/)[^/\s"'`]+/g, '$1~')
    .replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED_TOKEN]')
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      '[REDACTED_JWT]',
    );
}

export function recordMobileBreadcrumb(
  category: string,
  message: string,
  level: MobileBreadcrumb['level'] = 'info',
): void {
  const clean = scrubMobileText(message).trim().slice(0, 220);
  if (!clean) return;
  breadcrumbs.push({
    timestamp: new Date().toISOString(),
    category: category.slice(0, 32),
    level,
    message: clean,
  });
  if (breadcrumbs.length > MAX_BREADCRUMBS) {
    breadcrumbs.splice(0, breadcrumbs.length - MAX_BREADCRUMBS);
  }
}

function normalizeEndpoint(endpoint?: string | null): string {
  const raw = String(endpoint ?? '')
    .trim()
    .replace(/\/+$/, '');
  return /^https?:\/\//i.test(raw) ? raw : DEFAULT_ENDPOINT;
}

function detectMobilePlatform(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/android/i.test(ua)) return 'android-arm64';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  return 'mobile-web';
}

export function installMobileErrorReporter(options: {
  getEndpoint(): string;
  getVersion(): string;
  getClientId(): string;
  getRoute(): string;
}): () => void {
  const send = (rawError: unknown, source: string) => {
    const known = rawError instanceof Error ? rawError : null;
    const rawMsg = known ? `${known.name}: ${known.message}` : String(rawError ?? '');
    const message = scrubMobileText(rawMsg).trim().slice(0, 1000);
    if (!message || IGNORED.some((pattern) => pattern.test(message))) return;
    const stack = scrubMobileText(known?.stack ?? '').slice(0, 8000);

    recentErrors.push({
      timestamp: new Date().toISOString(),
      source,
      message,
      stack: stack.slice(0, 2000),
    });
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.splice(0, recentErrors.length - MAX_RECENT_ERRORS);
    }
    recordMobileBreadcrumb('error', `${source}: ${message}`, 'error');

    if (!mobileErrorReportsOn()) return;
    const key = `${message}\n${stack.slice(0, 300)}`;
    if (sentKeys.has(key) || sentKeys.size >= PER_SESSION) return;
    sentKeys.add(key);

    const endpoint = normalizeEndpoint(options.getEndpoint());
    void fetch(`${endpoint}/v1/errors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message,
        stack,
        source: `mobile:${source}`,
        errorType: known?.name ?? 'Error',
        page: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 80) : 'android',
        route: options.getRoute().slice(0, 120),
        version: options.getVersion().slice(0, 40),
        platform: detectMobilePlatform(),
        device: options.getClientId() || 'android-client',
        breadcrumbs: breadcrumbs.slice(),
      }),
    }).catch(() => {});
  };

  const onError = (event: ErrorEvent) => send(event.error ?? event.message, 'error');
  const onRejection = (event: PromiseRejectionEvent) => send(event.reason, 'promise');
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

export async function submitMobileFeedback(params: {
  endpoint?: string | null;
  version: string;
  clientId?: string | null;
  route: string;
  feedbackType: MobileFeedbackType;
  title?: string;
  description: string;
  contact?: string;
  attachDiagnostics?: boolean;
}): Promise<{ id?: string; accepted?: boolean }> {
  const description = scrubMobileText(params.description).trim().slice(0, 6000);
  if (!description) throw new Error('请填写问题描述。');
  const endpoint = normalizeEndpoint(params.endpoint);
  const response = await fetch(`${endpoint}/v1/feedback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      feedbackType: params.feedbackType,
      title: scrubMobileText(params.title ?? '')
        .trim()
        .slice(0, 180),
      description,
      contact: scrubMobileText(params.contact ?? '')
        .trim()
        .slice(0, 120),
      route: params.route.slice(0, 120),
      page: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 80) : 'android',
      version: params.version.slice(0, 40),
      platform: detectMobilePlatform(),
      device: params.clientId || 'android-client',
      breadcrumbs: params.attachDiagnostics === false ? [] : breadcrumbs.slice(),
      recentErrors: params.attachDiagnostics === false ? [] : recentErrors.slice(),
      context: { attachDiagnostics: params.attachDiagnostics !== false },
    }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    id?: string;
    accepted?: boolean;
    error?: string;
  };
  if (!response.ok) throw new Error(data.error || `提交失败（HTTP ${response.status}）`);
  return data;
}
