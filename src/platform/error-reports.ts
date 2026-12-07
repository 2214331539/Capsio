// Errors the app didn't catch go to the service (server errors.mjs + autobug),
// so they get fixed before anyone has to write in. Settings → 数据与备份 turns it off.
// Only scrubbed telemetry (never file or document content) is sent.

import { invoke, isTauri } from '@tauri-apps/api/core';
import { storageKeys } from '../domain/storage-keys';

export type ErrorBreadcrumb = {
  timestamp: string;
  category: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
};

export type RecentErrorEntry = {
  timestamp: string;
  source: string;
  message: string;
  stack: string;
};

export type FeedbackType = 'bug' | 'crash' | 'ux' | 'feature';

export type FeedbackSubmission = {
  feedbackType: FeedbackType;
  title?: string;
  description: string;
  contact?: string;
  screenshotDataUrl?: string;
  attachDiagnostics?: boolean;
};

const PER_SESSION = 20;
const MAX_BREADCRUMBS = 40;
const MAX_RECENT_ERRORS = 10;
// Noise that says nothing about a bug.
const IGNORED = [/ResizeObserver loop/i, /^Script error\.?$/i, /AbortError/];
const sent = new Set<string>();
const breadcrumbs: ErrorBreadcrumb[] = [];
const recentErrors: RecentErrorEntry[] = [];
// Which system and web engine reported it, sent as the report's page; filled in once at start.
let environment = '';
let installed = false;

export function errorReportsOn() {
  try {
    return localStorage.getItem(storageKeys.errorReports) !== 'off';
  } catch {
    return true;
  }
}

export function setErrorReports(on: boolean) {
  try {
    localStorage.setItem(storageKeys.errorReports, on ? 'on' : 'off');
  } catch {
    /* Without storage the switch lasts until the app closes. */
  }
}

/** Blanks account names in home-folder paths and redacts common credentials/tokens. */
export function scrub(text: string) {
  return text
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'`]+/gi, '$1~')
    .replace(/(\/(?:Users|home)\/)[^/\s"'`]+/g, '$1~')
    .replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED_TOKEN]')
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      '[REDACTED_JWT]',
    );
}

export function recordBreadcrumb(
  category: string,
  message: string,
  level: ErrorBreadcrumb['level'] = 'info',
) {
  const clean = scrub(message).trim().slice(0, 240);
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

export function getBreadcrumbs(): ErrorBreadcrumb[] {
  return breadcrumbs.slice();
}

export function getRecentErrors(): RecentErrorEntry[] {
  return recentErrors.slice();
}

function currentRoute(): string {
  try {
    return `${window.location.pathname}${window.location.hash}`.slice(0, 120);
  } catch {
    return '';
  }
}

/** What gets sent for an error, or null when it isn't worth sending. */
export function errorReport(error: unknown, source: string) {
  const known = error instanceof Error ? error : null;
  const text = known ? `${known.name}: ${known.message}` : String(error ?? '');
  const message = scrub(text).trim().slice(0, 1000);
  if (!message || IGNORED.some((pattern) => pattern.test(message))) return null;
  return {
    message,
    stack: scrub(known?.stack ?? '').slice(0, 8000),
    source,
    errorType: known?.name ?? 'Error',
  };
}

export function reportError(error: unknown, source: string) {
  const report = errorReport(error, source);
  if (!report) return;
  recentErrors.push({
    timestamp: new Date().toISOString(),
    source,
    message: report.message,
    stack: report.stack.slice(0, 2000),
  });
  if (recentErrors.length > MAX_RECENT_ERRORS) {
    recentErrors.splice(0, recentErrors.length - MAX_RECENT_ERRORS);
  }
  recordBreadcrumb('error', `${source}: ${report.message}`, 'error');

  if (!isTauri() || !errorReportsOn()) return;
  const key = `${report.message}\n${report.stack.slice(0, 300)}`;
  if (sent.has(key) || sent.size >= PER_SESSION) return;
  sent.add(key);
  void invoke('collaboration_report_error', {
    report: {
      ...report,
      page: environment,
      route: currentRoute(),
      breadcrumbs: getBreadcrumbs(),
    },
  }).catch(() => {});
}

export async function submitFeedback(
  input: FeedbackSubmission,
): Promise<{ id?: string; accepted?: boolean }> {
  const description = scrub(input.description).trim().slice(0, 6000);
  if (!description) throw new Error('请填写问题描述。');
  const payload = {
    feedbackType: input.feedbackType,
    title: scrub(input.title ?? '')
      .trim()
      .slice(0, 180),
    description,
    contact: scrub(input.contact ?? '')
      .trim()
      .slice(0, 120),
    screenshotDataUrl: input.screenshotDataUrl ?? '',
    page: environment,
    route: currentRoute(),
    breadcrumbs: input.attachDiagnostics === false ? [] : getBreadcrumbs(),
    recentErrors: input.attachDiagnostics === false ? [] : getRecentErrors(),
    context: {
      attachDiagnostics: input.attachDiagnostics !== false,
    },
  };
  if (isTauri()) {
    return invoke<{ id?: string; accepted?: boolean }>('collaboration_submit_feedback', {
      feedback: payload,
    });
  }
  const response = await fetch('https://capsio.cloud/v1/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, version: 'web', platform: navigator.platform || 'web' }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    id?: string;
    accepted?: boolean;
    error?: string;
  };
  if (!response.ok) throw new Error(data.error || `提交失败（HTTP ${response.status}）`);
  return data;
}

/** "Windows 10 (10.0.0) · WebView 131.0.2903.112": Windows 11 reports platform version 13 or later. */
export async function describeEnvironment(nav: Navigator = navigator) {
  const engine =
    /Edg\/([\d.]+)/.exec(nav.userAgent)?.[1] ?? /Chrome\/([\d.]+)/.exec(nav.userAgent)?.[1];
  let system = '';
  const hints = (
    nav as Navigator & {
      userAgentData?: {
        getHighEntropyValues(
          keys: string[],
        ): Promise<{ platform?: string; platformVersion?: string }>;
      };
    }
  ).userAgentData;
  try {
    const { platform = '', platformVersion = '' } =
      (await hints?.getHighEntropyValues(['platformVersion'])) ?? {};
    const major = Number(platformVersion.split('.')[0]);
    const windows = major >= 13 ? 'Windows 11' : major > 0 ? 'Windows 10' : 'Windows';
    system =
      platform === 'Windows'
        ? `${windows} (${platformVersion})`
        : [platform, platformVersion].filter(Boolean).join(' ');
  } catch {
    /* Without client hints the engine version still helps. */
  }
  return [system, engine && `WebView ${engine}`].filter(Boolean).join(' · ').slice(0, 80);
}

/** Reports what reaches the window: uncaught errors, rejected promises nobody handled. */
export function installErrorReports() {
  if (installed) return;
  installed = true;
  void describeEnvironment().then((text) => (environment = text));
  recordBreadcrumb('lifecycle', 'App error reporting initialized');
  window.addEventListener('error', (event) => reportError(event.error ?? event.message, 'error'));
  window.addEventListener('unhandledrejection', (event) => reportError(event.reason, 'promise'));
  window.addEventListener('hashchange', () => recordBreadcrumb('navigation', currentRoute()));
}
