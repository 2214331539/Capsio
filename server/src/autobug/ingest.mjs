// AutoBug ingestion helpers: desktop/mobile/server error capture and in-app feedback.

import { bearer, fail } from '../http.mjs';
import { verifyToken } from '../jwt.mjs';
import { createRateLimiter } from '../rate-limit.mjs';
import {
  analyzePromptInjection,
  cleanBreadcrumbs,
  cleanRecentErrors,
  cleanScreenshotDataUrl,
  computeFeedbackFingerprint,
  inferSeverity,
  neutralizeBoundaryTags,
  scrubText,
  scrubValue,
} from './sanitize.mjs';
import { idOf, sha256 } from './shared.mjs';

const FEEDBACK_PER_WINDOW = 10;
const feedbackLimiter = createRateLimiter({ windowMs: 10 * 60_000, maxKeys: 10_000 });

function classifyErrorSource(platform = '', source = '') {
  const combined = `${platform} ${source}`.toLowerCase();
  if (combined.includes('server')) return 'server_error';
  if (combined.includes('android') || combined.includes('ios') || combined.includes('mobile'))
    return 'mobile_error';
  return 'desktop_error';
}

function classifyFeedbackSource(platform = '') {
  const lower = String(platform).toLowerCase();
  return lower.includes('android') || lower.includes('ios') || lower.includes('mobile')
    ? 'mobile_feedback'
    : 'desktop_feedback';
}

function optionalReporter(request, config) {
  try {
    const token = bearer(request);
    if (!token || !config?.jwtSecret) return null;
    const payload = verifyToken(token, config.jwtSecret, config.jwtIssuer);
    return payload.tokenType === 'access' ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * Records an automatic error report (Desktop, Mobile, or Server) into the unified
 * `bug_issues` + `bug_events` store. Reopens resolved issues as regressions.
 */
export async function recordBugError(db, payload) {
  const message = scrubText(payload.message ?? '', 1000).trim();
  if (!message) return null;
  const stack = scrubText(payload.stack ?? '', 8000).trim();
  const source = payload.bugSource || classifyErrorSource(payload.platform, payload.source);
  const version = String(payload.version ?? '')
    .slice(0, 40)
    .trim();
  const platform = String(payload.platform ?? '')
    .slice(0, 40)
    .trim();
  const page = scrubText(payload.page ?? '', 120).trim();
  const route = scrubText(payload.route ?? '', 120).trim();
  const breadcrumbs = cleanBreadcrumbs(payload.breadcrumbs);
  const context = scrubValue({
    originSource: payload.source ?? '',
    errorType: payload.errorType ?? '',
    ...(payload.context && typeof payload.context === 'object' ? payload.context : {}),
  });
  const risk = analyzePromptInjection(`${message}\n${stack.slice(0, 2000)}`);
  const severity = inferSeverity({ kind: 'error', message, stack });
  const title = neutralizeBoundaryTags(message.split(/\r?\n/)[0]).slice(0, 180);
  const issueId = idOf('bug');
  const triageNotes = `自动捕获 ${source}（注入风险：${risk.level}）`;

  const upserted = await db.query(
    `INSERT INTO bug_issues(
       id, fingerprint, source, kind, title, message, stack, page, route, version, platform,
       severity, injection_risk, injection_score, injection_reasons, triage_notes, status, last_user_id
     )
     VALUES ($1, $2, $3, 'error', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, 'pending_review', $16)
     ON CONFLICT (fingerprint) DO UPDATE SET
       occurrence_count = bug_issues.occurrence_count + 1,
       last_at = NOW(),
       last_user_id = COALESCE(EXCLUDED.last_user_id, bug_issues.last_user_id),
       stack = CASE WHEN EXCLUDED.stack <> '' THEN EXCLUDED.stack ELSE bug_issues.stack END,
       route = CASE WHEN EXCLUDED.route <> '' THEN EXCLUDED.route ELSE bug_issues.route END,
       regression_count = CASE
         WHEN bug_issues.status = 'resolved' THEN bug_issues.regression_count + 1
         ELSE bug_issues.regression_count
       END,
       status = CASE
         WHEN bug_issues.status = 'resolved' THEN 'pending_review'
         ELSE bug_issues.status
       END,
       resolved_at = CASE
         WHEN bug_issues.status = 'resolved' THEN NULL
         ELSE bug_issues.resolved_at
       END
     RETURNING id, status`,
    [
      issueId,
      payload.fingerprint,
      source,
      title,
      neutralizeBoundaryTags(message),
      neutralizeBoundaryTags(stack),
      page,
      route,
      version,
      platform,
      severity,
      risk.level,
      risk.score,
      JSON.stringify(risk.reasons),
      triageNotes,
      payload.userId ?? null,
    ],
  );
  const actualId = upserted.rows[0]?.id;
  if (!actualId) return null;

  if (payload.device) {
    await db.query(
      'INSERT INTO bug_issue_devices(issue_id, device) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [actualId, String(payload.device).slice(0, 64)],
    );
  }
  await db.query(
    `INSERT INTO bug_events(
       id, issue_id, source, kind, message, stack, breadcrumbs, context, version, platform, route, user_id
     )
     VALUES ($1, $2, $3, 'error', $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)`,
    [
      idOf('evt'),
      actualId,
      source,
      neutralizeBoundaryTags(message),
      neutralizeBoundaryTags(stack),
      JSON.stringify(breadcrumbs),
      JSON.stringify(context),
      version,
      platform,
      route,
      payload.userId ?? null,
    ],
  );
  return { id: actualId, status: upserted.rows[0].status };
}

/** Records an in-app user feedback / bug report (Desktop or Mobile). */
export async function recordBugFeedback(db, config, request, address, input) {
  if (!feedbackLimiter.take(address, FEEDBACK_PER_WINDOW).allowed) {
    throw fail(429, '提交反馈过于频繁，请稍后再试。');
  }
  const feedbackType = ['bug', 'crash', 'ux', 'feature'].includes(input?.feedbackType)
    ? input.feedbackType
    : 'bug';
  const rawDescription = String(input?.description ?? '').trim();
  if (!rawDescription) throw fail(400, '请填写问题描述。');
  const description = scrubText(rawDescription, 6000).trim();
  const titleInput = scrubText(input?.title ?? '', 180).trim();
  const title = neutralizeBoundaryTags(
    titleInput || `[${feedbackType.toUpperCase()}] ${description.split(/\r?\n/)[0]}`,
  ).slice(0, 180);

  const screenshot = cleanScreenshotDataUrl(input?.screenshotDataUrl);
  if (screenshot === null) {
    throw fail(400, '截图仅支持 2 MB 以内的 PNG、JPG 或 WebP 图片。');
  }

  const version = String(input?.version ?? '')
    .slice(0, 40)
    .trim();
  const platform = String(input?.platform ?? '')
    .slice(0, 40)
    .trim();
  const route = scrubText(input?.route ?? '', 120).trim();
  const page = scrubText(input?.page ?? '', 120).trim();
  const contact = scrubText(input?.contact ?? '', 120).trim();
  const breadcrumbs = cleanBreadcrumbs(input?.breadcrumbs);
  const recentErrors = cleanRecentErrors(input?.recentErrors);
  const context = scrubValue(
    input?.context && typeof input.context === 'object' ? input.context : {},
  );
  const combinedStack = recentErrors
    .map((item) => `${item.message}${item.stack ? `\n${item.stack}` : ''}`)
    .join('\n---\n')
    .slice(0, 8000);

  const risk = analyzePromptInjection(`${title}\n${description}`);
  const severity = inferSeverity({ kind: feedbackType, message: description, feedbackType });
  const source = classifyFeedbackSource(platform);
  const fingerprint = computeFeedbackFingerprint({
    feedbackType,
    route,
    title: titleInput,
    description,
  });
  const userId = optionalReporter(request, config);
  const device = sha256(String(input?.device || address)).slice(0, 24);
  const issueId = idOf('bug');
  const triageNotes = `应用内 ${feedbackType} 反馈（注入风险：${risk.level}）`;

  const upserted = await db.query(
    `INSERT INTO bug_issues(
       id, fingerprint, source, kind, title, description, message, stack, page, route, version, platform,
       severity, injection_risk, injection_score, injection_reasons, triage_notes, status, last_user_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, 'pending_review', $18)
     ON CONFLICT (fingerprint) DO UPDATE SET
       occurrence_count = bug_issues.occurrence_count + 1,
       last_at = NOW(),
       last_user_id = COALESCE(EXCLUDED.last_user_id, bug_issues.last_user_id),
       regression_count = CASE
         WHEN bug_issues.status = 'resolved' THEN bug_issues.regression_count + 1
         ELSE bug_issues.regression_count
       END,
       status = CASE
         WHEN bug_issues.status = 'resolved' THEN 'pending_review'
         ELSE bug_issues.status
       END,
       resolved_at = CASE
         WHEN bug_issues.status = 'resolved' THEN NULL
         ELSE bug_issues.resolved_at
       END
     RETURNING id, status, title`,
    [
      issueId,
      fingerprint,
      source,
      feedbackType,
      title,
      risk.sanitizedText,
      risk.sanitizedText.slice(0, 1000),
      neutralizeBoundaryTags(combinedStack),
      page,
      route,
      version,
      platform,
      severity,
      risk.level,
      risk.score,
      JSON.stringify(risk.reasons),
      triageNotes,
      userId,
    ],
  );
  const actual = upserted.rows[0] ?? { id: issueId, status: 'pending_review', title };

  await db.query(
    'INSERT INTO bug_issue_devices(issue_id, device) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [actual.id, device],
  );
  await db.query(
    `INSERT INTO bug_events(
       id, issue_id, source, kind, message, stack, breadcrumbs, recent_errors, context,
       screenshot_data, contact, version, platform, route, user_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15)`,
    [
      idOf('evt'),
      actual.id,
      source,
      feedbackType,
      risk.sanitizedText,
      neutralizeBoundaryTags(combinedStack),
      JSON.stringify(breadcrumbs),
      JSON.stringify(recentErrors),
      JSON.stringify(context),
      screenshot,
      contact,
      version,
      platform,
      route,
      userId,
    ],
  );
  return { id: actual.id, status: actual.status, title: actual.title };
}

/** Captures unhandled server-side 5xx errors into `bug_issues` without ever throwing. */
export async function recordServerError(db, error, { method = '', path = '' } = {}) {
  try {
    if (!db || typeof db.query !== 'function') return;
    const message = `${error?.name || 'Error'}: ${error?.message || String(error ?? 'Server 500')}`;
    const stack = String(error?.stack ?? '');
    const top = stack
      .split('\n')
      .slice(0, 4)
      .join('\n')
      .replace(/:\d+:\d+/g, '');
    const shape = message.replace(/(["'`]).*?\1/g, '$1$1').replace(/\d+/g, '0');
    const fp = sha256(`server\n${path}\n${shape}\n${top}`).slice(0, 32);
    await recordBugError(db, {
      fingerprint: fp,
      bugSource: 'server_error',
      source: 'http-500',
      message,
      stack,
      route: `${method} ${path}`.trim(),
      page: 'capsio-server',
      version: process.env.CAPSIO_SERVER_VERSION || 'server',
      platform: `node-${process.version}`,
      device: 'capsio-server',
    });
  } catch {
    /* Server error capture is best-effort and must never mask the real response. */
  }
}
