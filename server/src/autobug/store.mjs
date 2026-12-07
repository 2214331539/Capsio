// AutoBug control-plane persistence: issues, events, approval workflow, repair
// run queue, worker registry, and source-map storage on Capsio's PostgreSQL DB.

import crypto from 'node:crypto';
import { withTransaction } from '../db.mjs';
import { bearer, fail } from '../http.mjs';
import { verifyToken } from '../jwt.mjs';
import { createRateLimiter } from '../rate-limit.mjs';
import { chinaDay } from '../billing/plans.mjs';
import { maskPhone } from '../admin/queries.mjs';
import {
  analyzePromptInjection,
  cleanBreadcrumbs,
  cleanRecentErrors,
  cleanScreenshotDataUrl,
  computeFeedbackFingerprint,
  computeSnapshotHash,
  inferSeverity,
  neutralizeBoundaryTags,
  scrubText,
  scrubValue,
} from './sanitize.mjs';

const SETTINGS_KEY = 'autobug_config';
const FEEDBACK_PER_WINDOW = 10;
const feedbackLimiter = createRateLimiter({ windowMs: 10 * 60_000, maxKeys: 10_000 });

export const VALID_ISSUE_STATUSES = [
  'pending_review',
  'approved',
  'queued',
  'repairing',
  'pr_opened',
  'resolved',
  'ignored',
];
export const VALID_SEVERITIES = ['low', 'medium', 'high', 'critical'];
export const VALID_RUNNERS = ['codex', 'claude', 'mock'];

export const DEFAULT_BUG_SETTINGS = {
  reviewTime: '20:00',
  timezone: 'Asia/Shanghai',
  autoDispatchEnabled: false,
  autoDispatchTime: '20:30',
  dailyRepairLimit: 5,
  defaultRunner: 'codex',
  maxChangedFiles: 12,
  maxChangedLines: 400,
  feishuEnabled: false,
  feishuWebhook: '',
  feishuNote: '飞书晚间审批提醒已预留配置位，当前仅保存配置，暂不主动外发推送。',
  forbiddenPaths: [
    '.github/workflows/**',
    '**/.env*',
    'scripts/publish-installer.mjs',
    'scripts/android-build.mjs',
    '**/*.jks',
    'server/src/auth.mjs',
    'server/src/billing/**',
  ],
};

const idOf = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const n = (value) => Number(value ?? 0);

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

export function normalizeBugSettings(raw) {
  const merged = { ...DEFAULT_BUG_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const hhmm = (value, fallback) =>
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value ?? '')) ? String(value) : fallback;
  const clampInt = (value, min, max, fallback) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
  };
  const forbiddenPaths = Array.isArray(merged.forbiddenPaths)
    ? merged.forbiddenPaths
        .map((item) => String(item ?? '').trim())
        .filter(Boolean)
        .slice(0, 40)
    : DEFAULT_BUG_SETTINGS.forbiddenPaths;
  return {
    reviewTime: hhmm(merged.reviewTime, DEFAULT_BUG_SETTINGS.reviewTime),
    timezone: 'Asia/Shanghai',
    autoDispatchEnabled: Boolean(merged.autoDispatchEnabled),
    autoDispatchTime: hhmm(merged.autoDispatchTime, DEFAULT_BUG_SETTINGS.autoDispatchTime),
    dailyRepairLimit: clampInt(merged.dailyRepairLimit, 1, 50, 5),
    defaultRunner: VALID_RUNNERS.includes(merged.defaultRunner) ? merged.defaultRunner : 'codex',
    maxChangedFiles: clampInt(merged.maxChangedFiles, 1, 50, 12),
    maxChangedLines: clampInt(merged.maxChangedLines, 20, 4000, 400),
    // Reserved for upcoming Feishu reminder integration; never sends outbound hooks yet.
    feishuEnabled: Boolean(merged.feishuEnabled),
    feishuWebhook: String(merged.feishuWebhook ?? '')
      .trim()
      .slice(0, 300),
    feishuNote: DEFAULT_BUG_SETTINGS.feishuNote,
    forbiddenPaths,
  };
}

export async function getBugSettings(db) {
  const result = await db.query('SELECT value FROM app_settings WHERE key = $1', [SETTINGS_KEY]);
  if (!result.rows[0]?.value) return { ...DEFAULT_BUG_SETTINGS };
  try {
    return normalizeBugSettings(JSON.parse(result.rows[0].value));
  } catch {
    return { ...DEFAULT_BUG_SETTINGS };
  }
}

export async function saveBugSettings(db, patch, adminId) {
  const current = await getBugSettings(db);
  const next = normalizeBugSettings({ ...current, ...patch });
  if (
    next.feishuWebhook &&
    !/^https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/.test(
      next.feishuWebhook,
    )
  ) {
    throw fail(400, '飞书 Webhook 地址格式不正确（需为 open.feishu.cn 机器人地址）。');
  }
  await db.query(
    `INSERT INTO app_settings(key, value, updated_by, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()`,
    [SETTINGS_KEY, JSON.stringify(next), adminId ?? null],
  );
  return { before: current, after: next };
}

function issueView(row) {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    source: row.source,
    kind: row.kind,
    title: row.title,
    description: row.description ?? '',
    message: row.message ?? '',
    stack: row.stack ?? '',
    symbolicatedStack: row.symbolicated_stack ?? '',
    page: row.page ?? '',
    route: row.route ?? '',
    version: row.version ?? '',
    platform: row.platform ?? '',
    severity: row.severity,
    injectionRisk: row.injection_risk ?? 'none',
    injectionScore: n(row.injection_score),
    injectionReasons: Array.isArray(row.injection_reasons) ? row.injection_reasons : [],
    triageNotes: row.triage_notes ?? '',
    status: row.status,
    occurrenceCount: n(row.occurrence_count),
    regressionCount: n(row.regression_count),
    devices: n(row.devices),
    userId: row.last_user_id ?? null,
    user: row.last_user_id ? row.nickname || maskPhone(row.phone) : '',
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    approvedSnapshotHash: row.approved_snapshot_hash ?? '',
    repairInstructions: row.repair_instructions ?? '',
    preferredRunner: row.preferred_runner ?? '',
    dryRun: Boolean(row.dry_run),
    prUrl: row.pr_url ?? '',
    prBranch: row.pr_branch ?? '',
    latestRunId: row.latest_run_id ?? null,
    latestRunStatus: row.latest_run_status ?? null,
    firstAt: row.first_at,
    lastAt: row.last_at,
    resolvedAt: row.resolved_at ?? null,
  };
}

function eventView(row) {
  return {
    id: row.id,
    issueId: row.issue_id,
    source: row.source,
    kind: row.kind,
    message: row.message ?? '',
    stack: row.stack ?? '',
    symbolicatedStack: row.symbolicated_stack ?? '',
    breadcrumbs: Array.isArray(row.breadcrumbs) ? row.breadcrumbs : [],
    recentErrors: Array.isArray(row.recent_errors) ? row.recent_errors : [],
    context: row.context && typeof row.context === 'object' ? row.context : {},
    screenshotData: row.screenshot_data ?? '',
    contact: row.contact ?? '',
    version: row.version ?? '',
    platform: row.platform ?? '',
    route: row.route ?? '',
    userId: row.user_id ?? null,
    user: row.user_id ? row.nickname || maskPhone(row.phone) : '',
    createdAt: row.created_at,
  };
}

function runView(row) {
  return {
    id: row.id,
    issueId: row.issue_id,
    issueTitle: row.issue_title ?? '',
    issueSeverity: row.issue_severity ?? '',
    issueSource: row.issue_source ?? '',
    workerId: row.worker_id ?? '',
    workerName: row.worker_name ?? '',
    runner: row.runner,
    dryRun: Boolean(row.dry_run),
    status: row.status,
    instructions: row.instructions ?? '',
    snapshotHash: row.snapshot_hash ?? '',
    branchName: row.branch_name ?? '',
    prUrl: row.pr_url ?? '',
    summary: row.summary ?? '',
    diffStat: row.diff_stat ?? '',
    diffPreview: row.diff_preview ?? '',
    redCheckVerified: Boolean(row.red_check_verified),
    testsPassed: Boolean(row.tests_passed),
    logs: Array.isArray(row.logs) ? row.logs : [],
    errorMessage: row.error_message ?? '',
    triggeredBy: row.triggered_by ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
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

async function todayRunCount(db, now = new Date()) {
  const day = chinaDay(now);
  const result = await db.query(
    `SELECT COUNT(*) AS count FROM bug_repair_runs
      WHERE (created_at AT TIME ZONE 'Asia/Shanghai')::date = $1::date
        AND status <> 'cancelled'`,
    [day],
  );
  return n(result.rows[0]?.count);
}

export async function bugOverviewCounts(db, now = new Date()) {
  const [counts, workers, todayRuns, settings] = await Promise.all([
    db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending_review') AS pending_review,
         COUNT(*) FILTER (WHERE status = 'pending_review' AND severity = 'critical') AS pending_critical,
         COUNT(*) FILTER (WHERE status = 'approved') AS approved,
         COUNT(*) FILTER (WHERE status = 'queued') AS queued,
         COUNT(*) FILTER (WHERE status = 'repairing') AS repairing,
         COUNT(*) FILTER (WHERE status = 'pr_opened') AS pr_opened,
         COUNT(*) FILTER (WHERE status = 'resolved') AS resolved,
         COUNT(*) FILTER (WHERE status = 'ignored') AS ignored
       FROM bug_issues`,
    ),
    db.query(
      `SELECT COUNT(*) AS online FROM bug_workers
        WHERE revoked_at IS NULL AND last_seen_at > $1`,
      [new Date(now.getTime() - 180_000)],
    ),
    todayRunCount(db, now),
    getBugSettings(db),
  ]);
  const row = counts.rows[0] ?? {};
  return {
    pendingReview: n(row.pending_review),
    pendingCritical: n(row.pending_critical),
    approved: n(row.approved),
    queued: n(row.queued),
    repairing: n(row.repairing),
    prOpened: n(row.pr_opened),
    resolved: n(row.resolved),
    ignored: n(row.ignored),
    onlineWorkers: n(workers.rows[0]?.online),
    todayRuns,
    dailyRepairLimit: settings.dailyRepairLimit,
    reviewTime: settings.reviewTime,
  };
}

export async function listBugs(db, query = {}, now = new Date()) {
  const tab = query.tab || 'review';
  const status = String(query.status ?? 'all');
  const source = String(query.source ?? 'all');
  const severity = String(query.severity ?? 'all');
  const q = String(query.q ?? '')
    .trim()
    .slice(0, 80);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const offset = Math.max(0, Number(query.offset) || 0);

  const clauses = [];
  const params = [];
  const add = (clause, value) => {
    params.push(value);
    clauses.push(clause.replace('$?', `$${params.length}`));
  };

  if (tab === 'review' && status === 'all') {
    clauses.push("b.status IN ('pending_review', 'approved', 'queued', 'repairing', 'pr_opened')");
  } else if (status !== 'all') {
    add('b.status = $?', status);
  }
  if (source !== 'all') add('b.source = $?', source);
  if (severity !== 'all') add('b.severity = $?', severity);
  if (q) {
    params.push(`%${q}%`);
    const idx = `$${params.length}`;
    clauses.push(
      `(b.title ILIKE ${idx} OR b.message ILIKE ${idx} OR b.description ILIKE ${idx} OR b.route ILIKE ${idx} OR b.id ILIKE ${idx})`,
    );
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const [totalRes, listRes, summary, settings] = await Promise.all([
    db.query(`SELECT COUNT(*) AS total FROM bug_issues b ${where}`, params),
    db.query(
      `SELECT b.*, u.phone, u.nickname,
              (SELECT COUNT(*) FROM bug_issue_devices d WHERE d.issue_id = b.id) AS devices,
              lr.id AS latest_run_id, lr.status AS latest_run_status
         FROM bug_issues b
         LEFT JOIN users u ON u.id = b.last_user_id
         LEFT JOIN LATERAL (
           SELECT id, status FROM bug_repair_runs r
            WHERE r.issue_id = b.id
            ORDER BY r.created_at DESC LIMIT 1
         ) lr ON TRUE
         ${where}
        ORDER BY
          CASE b.status
            WHEN 'pending_review' THEN 0
            WHEN 'approved' THEN 1
            WHEN 'queued' THEN 2
            WHEN 'repairing' THEN 3
            WHEN 'pr_opened' THEN 4
            ELSE 5
          END,
          CASE b.severity
            WHEN 'critical' THEN 0
            WHEN 'high' THEN 1
            WHEN 'medium' THEN 2
            ELSE 3
          END,
          b.last_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      params,
    ),
    bugOverviewCounts(db, now),
    getBugSettings(db),
  ]);

  return {
    total: n(totalRes.rows[0]?.total),
    issues: listRes.rows.map(issueView),
    summary,
    settings,
  };
}

export async function getBugDetail(db, id) {
  const [issueRes, eventsRes, runsRes] = await Promise.all([
    db.query(
      `SELECT b.*, u.phone, u.nickname,
              (SELECT COUNT(*) FROM bug_issue_devices d WHERE d.issue_id = b.id) AS devices
         FROM bug_issues b LEFT JOIN users u ON u.id = b.last_user_id
        WHERE b.id = $1`,
      [id],
    ),
    db.query(
      `SELECT e.*, u.phone, u.nickname
         FROM bug_events e LEFT JOIN users u ON u.id = e.user_id
        WHERE e.issue_id = $1
        ORDER BY e.created_at DESC LIMIT 12`,
      [id],
    ),
    db.query(
      `SELECT r.*, b.title AS issue_title, b.severity AS issue_severity, b.source AS issue_source
         FROM bug_repair_runs r JOIN bug_issues b ON b.id = r.issue_id
        WHERE r.issue_id = $1
        ORDER BY r.created_at DESC LIMIT 20`,
      [id],
    ),
  ]);
  if (!issueRes.rows[0]) return null;
  return {
    issue: issueView(issueRes.rows[0]),
    events: eventsRes.rows.map(eventView),
    runs: runsRes.rows.map(runView),
  };
}

async function enqueueRunForIssue(
  db,
  issueRow,
  { adminId, runner, dryRun, instructions, snapshotHash },
) {
  const active = await db.query(
    `SELECT id FROM bug_repair_runs WHERE issue_id = $1 AND status IN ('queued', 'running') LIMIT 1`,
    [issueRow.id],
  );
  if (active.rows[0]) return { runId: active.rows[0].id, alreadyQueued: true };

  const runId = idOf('run');
  const effectiveRunner = VALID_RUNNERS.includes(runner) ? runner : 'codex';
  await db.query(
    `INSERT INTO bug_repair_runs(
       id, issue_id, runner, dry_run, status, instructions, snapshot_hash, triggered_by
     )
     VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7)`,
    [
      runId,
      issueRow.id,
      effectiveRunner,
      Boolean(dryRun),
      instructions ?? '',
      snapshotHash ?? '',
      adminId ?? null,
    ],
  );
  await db.query(`UPDATE bug_issues SET status = 'queued' WHERE id = $1`, [issueRow.id]);
  return { runId, alreadyQueued: false };
}

export async function approveBug(db, id, options = {}) {
  const existing = await db.query('SELECT * FROM bug_issues WHERE id = $1', [id]);
  const row = existing.rows[0];
  if (!row) throw fail(404, 'Bug 不存在。');

  const settings = await getBugSettings(db);
  const instructions = scrubText(
    options.instructions ?? row.repair_instructions ?? '',
    2000,
  ).trim();
  const runner = VALID_RUNNERS.includes(options.runner)
    ? options.runner
    : row.preferred_runner || settings.defaultRunner;
  const dryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : Boolean(row.dry_run);
  const snapshotHash = computeSnapshotHash({ ...row, repair_instructions: instructions });

  await db.query(
    `UPDATE bug_issues
        SET status = 'approved',
            approved_by = $2,
            approved_at = NOW(),
            approved_snapshot_hash = $3,
            repair_instructions = $4,
            preferred_runner = $5,
            dry_run = $6
      WHERE id = $1`,
    [id, options.adminId ?? null, snapshotHash, instructions, runner, dryRun],
  );

  let run = null;
  if (options.dispatchNow) {
    const usedToday = await todayRunCount(db);
    if (usedToday >= settings.dailyRepairLimit) {
      throw fail(
        429,
        `今日已派发 ${usedToday} 个修复任务，达到每日上限（${settings.dailyRepairLimit}）。`,
      );
    }
    run = await enqueueRunForIssue(db, row, {
      adminId: options.adminId,
      runner,
      dryRun,
      instructions,
      snapshotHash,
    });
  }
  return { id, title: row.title, status: run ? 'queued' : 'approved', snapshotHash, run };
}

export async function dispatchApprovedBugs(
  db,
  { adminId = null, limit = null } = {},
  now = new Date(),
) {
  const settings = await getBugSettings(db);
  const usedToday = await todayRunCount(db, now);
  const remaining = Math.max(0, settings.dailyRepairLimit - usedToday);
  const budget = limit ? Math.min(remaining, Math.max(1, Number(limit))) : remaining;
  if (budget <= 0) {
    return {
      dispatched: [],
      skippedForLimit: true,
      remaining: 0,
      limit: settings.dailyRepairLimit,
    };
  }

  const approved = await db.query(
    `SELECT * FROM bug_issues
      WHERE status = 'approved'
      ORDER BY
        CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
        approved_at ASC NULLS LAST,
        last_at DESC
      LIMIT $1`,
    [budget],
  );
  const dispatched = [];
  for (const row of approved.rows) {
    const res = await enqueueRunForIssue(db, row, {
      adminId,
      runner: row.preferred_runner || settings.defaultRunner,
      dryRun: row.dry_run,
      instructions: row.repair_instructions,
      snapshotHash: row.approved_snapshot_hash || computeSnapshotHash(row),
    });
    dispatched.push({ issueId: row.id, title: row.title, runId: res.runId });
  }
  return {
    dispatched,
    skippedForLimit: false,
    remaining: Math.max(0, remaining - dispatched.length),
    limit: settings.dailyRepairLimit,
  };
}

export async function batchUpdateBugs(db, { ids, action, adminId, instructions, runner, dryRun }) {
  if (!Array.isArray(ids) || !ids.length) throw fail(400, '请先勾选至少一条 Bug。');
  const uniqueIds = [...new Set(ids.map((v) => String(v).trim()).filter(Boolean))].slice(0, 50);
  if (!['approve', 'approve_and_dispatch', 'ignore', 'resolve', 'reopen'].includes(action)) {
    throw fail(400, '不支持的批量操作。');
  }

  const results = [];
  if (action === 'approve' || action === 'approve_and_dispatch') {
    for (const id of uniqueIds) {
      results.push(
        await approveBug(db, id, {
          adminId,
          instructions,
          runner,
          dryRun,
          dispatchNow: action === 'approve_and_dispatch',
        }),
      );
    }
    return { count: results.length, results };
  }

  const nextStatus =
    action === 'ignore' ? 'ignored' : action === 'resolve' ? 'resolved' : 'pending_review';
  const resolvedClause = nextStatus === 'resolved' ? 'NOW()' : 'NULL';
  const updated = await db.query(
    `UPDATE bug_issues
        SET status = $2,
            resolved_at = ${resolvedClause}
      WHERE id = ANY($1)
      RETURNING id, title, status`,
    [uniqueIds, nextStatus],
  );
  return { count: updated.rows.length, results: updated.rows };
}

export async function setBugStatus(db, id, status) {
  if (!VALID_ISSUE_STATUSES.includes(status)) throw fail(400, '无效的 Bug 状态。');
  const resolvedClause = status === 'resolved' ? 'NOW()' : 'NULL';
  const updated = await db.query(
    `UPDATE bug_issues SET status = $2, resolved_at = ${resolvedClause} WHERE id = $1 RETURNING id, title, status`,
    [id, status],
  );
  if (!updated.rows[0]) throw fail(404, 'Bug 不存在。');
  return updated.rows[0];
}

export async function listRepairRuns(db, query = {}) {
  const status = String(query.status ?? 'all');
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const where = status !== 'all' ? 'WHERE r.status = $1' : '';
  const params = status !== 'all' ? [status] : [];
  const result = await db.query(
    `SELECT r.*, b.title AS issue_title, b.severity AS issue_severity, b.source AS issue_source
       FROM bug_repair_runs r JOIN bug_issues b ON b.id = r.issue_id
       ${where}
      ORDER BY r.created_at DESC LIMIT ${limit}`,
    params,
  );
  return { runs: result.rows.map(runView) };
}

export async function getRepairRun(db, id) {
  const result = await db.query(
    `SELECT r.*, b.title AS issue_title, b.severity AS issue_severity, b.source AS issue_source
       FROM bug_repair_runs r JOIN bug_issues b ON b.id = r.issue_id
      WHERE r.id = $1`,
    [id],
  );
  return result.rows[0] ? runView(result.rows[0]) : null;
}

export async function cancelRepairRun(db, id) {
  const result = await db.query(
    `UPDATE bug_repair_runs
        SET status = 'cancelled', finished_at = NOW(), error_message = '管理员已取消'
      WHERE id = $1 AND status IN ('queued', 'running')
      RETURNING id, issue_id`,
    [id],
  );
  if (!result.rows[0]) throw fail(404, '未找到可取消的修复任务。');
  await db.query(
    `UPDATE bug_issues SET status = 'approved' WHERE id = $1 AND status IN ('queued', 'repairing')`,
    [result.rows[0].issue_id],
  );
  return result.rows[0];
}

// ---------- Worker Registry & Pull Protocol ----------

export async function createWorker(db, { name, adminId }) {
  const cleanName = String(name ?? '')
    .trim()
    .slice(0, 60);
  if (!cleanName) throw fail(400, '请填写 Worker 名称（如 Win-Dev-PC）。');
  const id = idOf('wrk');
  const token = `cbw_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = sha256(token);
  await db.query(
    `INSERT INTO bug_workers(id, name, token_hash, created_by) VALUES ($1, $2, $3, $4)`,
    [id, cleanName, tokenHash, adminId ?? null],
  );
  return { id, name: cleanName, token };
}

export async function listWorkers(db, now = new Date()) {
  const result = await db.query(
    `SELECT id, name, hostname, runners, status_note, last_seen_at, revoked_at, created_at
       FROM bug_workers
      ORDER BY revoked_at NULLS FIRST, last_seen_at DESC NULLS LAST, created_at DESC`,
  );
  const cutoff = now.getTime() - 180_000;
  return {
    workers: result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      hostname: row.hostname ?? '',
      runners: Array.isArray(row.runners) ? row.runners : [],
      statusNote: row.status_note ?? '',
      lastSeenAt: row.last_seen_at ?? null,
      revokedAt: row.revoked_at ?? null,
      createdAt: row.created_at,
      online:
        !row.revoked_at && !!row.last_seen_at && new Date(row.last_seen_at).getTime() >= cutoff,
    })),
  };
}

export async function revokeWorker(db, id) {
  const result = await db.query(
    'UPDATE bug_workers SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL RETURNING id, name',
    [id],
  );
  if (!result.rows[0]) throw fail(404, 'Worker 不存在或已吊销。');
  return result.rows[0];
}

export async function authenticateWorker(db, request) {
  const token = bearer(request);
  if (!token || !token.startsWith('cbw_')) throw fail(401, '缺少有效的 Worker 令牌。');
  const result = await db.query(
    'SELECT id, name, hostname, runners FROM bug_workers WHERE token_hash = $1 AND revoked_at IS NULL',
    [sha256(token)],
  );
  if (!result.rows[0]) throw fail(401, 'Worker 令牌无效或已吊销。');
  return result.rows[0];
}

export async function heartbeatWorker(
  db,
  workerId,
  { hostname = '', runners = [], statusNote = '' } = {},
) {
  const cleanRunners = Array.isArray(runners)
    ? runners.map((r) => String(r).slice(0, 24)).slice(0, 10)
    : [];
  await db.query(
    `UPDATE bug_workers
        SET hostname = $2,
            runners = $3::jsonb,
            status_note = $4,
            last_seen_at = NOW()
      WHERE id = $1`,
    [
      workerId,
      String(hostname).slice(0, 80),
      JSON.stringify(cleanRunners),
      String(statusNote).slice(0, 200),
    ],
  );
}

/** Atomically claims the oldest queued repair run for an authenticated pull worker. */
export async function claimNextRun(db, worker) {
  const claimed = await withTransaction(db, async (client) => {
    const next = await client.query(
      `SELECT * FROM bug_repair_runs
        WHERE status = 'queued'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
    );
    const run = next.rows[0];
    if (!run) return null;

    await client.query(
      `UPDATE bug_repair_runs
          SET status = 'running',
              worker_id = $2,
              worker_name = $3,
              started_at = NOW()
        WHERE id = $1`,
      [run.id, worker.id, worker.name],
    );
    await client.query(`UPDATE bug_issues SET status = 'repairing' WHERE id = $1`, [run.issue_id]);
    return { ...run, status: 'running', worker_id: worker.id, worker_name: worker.name };
  });

  if (!claimed) return null;
  const [detail, settings] = await Promise.all([
    getBugDetail(db, claimed.issue_id),
    getBugSettings(db),
  ]);
  return {
    run: runView(claimed),
    issue: detail?.issue ?? null,
    events: (detail?.events ?? []).slice(0, 3),
    policy: {
      forbiddenPaths: settings.forbiddenPaths,
      maxChangedFiles: settings.maxChangedFiles,
      maxChangedLines: settings.maxChangedLines,
      defaultRunner: settings.defaultRunner,
    },
  };
}

export async function appendRunLogs(db, runId, workerId, entries) {
  if (!Array.isArray(entries) || !entries.length) return;
  const normalized = entries
    .slice(0, 50)
    .map((item) => ({
      at: String(item?.at ?? new Date().toISOString()).slice(0, 40),
      level: ['info', 'warn', 'error', 'stdout', 'stderr'].includes(item?.level)
        ? item.level
        : 'info',
      message: scrubText(item?.message ?? '', 1200),
    }))
    .filter((item) => item.message);
  if (!normalized.length) return;

  const existing = await db.query(
    `SELECT logs FROM bug_repair_runs WHERE id = $1 AND worker_id = $2`,
    [runId, workerId],
  );
  if (!existing.rows[0]) throw fail(404, '修复任务不存在或不属于当前 Worker。');
  const current = Array.isArray(existing.rows[0].logs) ? existing.rows[0].logs : [];
  const merged = [...current, ...normalized].slice(-400);
  await db.query('UPDATE bug_repair_runs SET logs = $2::jsonb WHERE id = $1', [
    runId,
    JSON.stringify(merged),
  ]);
}

export async function completeRun(db, runId, workerId, result = {}) {
  const status = ['succeeded', 'failed', 'blocked'].includes(result.status)
    ? result.status
    : 'failed';
  const existing = await db.query(
    'SELECT id, issue_id, dry_run FROM bug_repair_runs WHERE id = $1 AND worker_id = $2',
    [runId, workerId],
  );
  const run = existing.rows[0];
  if (!run) throw fail(404, '修复任务不存在或不属于当前 Worker。');

  const branchName = String(result.branchName ?? '').slice(0, 160);
  const prUrl = String(result.prUrl ?? '').slice(0, 300);
  const summary = scrubText(result.summary ?? '', 4000);
  const diffStat = scrubText(result.diffStat ?? '', 4000);
  const diffPreview = scrubText(result.diffPreview ?? '', 16_000);
  const errorMessage = scrubText(result.errorMessage ?? '', 2000);

  await db.query(
    `UPDATE bug_repair_runs
        SET status = $2,
            branch_name = $3,
            pr_url = $4,
            summary = $5,
            diff_stat = $6,
            diff_preview = $7,
            red_check_verified = $8,
            tests_passed = $9,
            error_message = $10,
            finished_at = NOW()
      WHERE id = $1`,
    [
      runId,
      status,
      branchName,
      prUrl,
      summary,
      diffStat,
      diffPreview,
      Boolean(result.redCheckVerified),
      Boolean(result.testsPassed),
      errorMessage,
    ],
  );

  let nextIssueStatus = 'approved';
  if (status === 'succeeded' && prUrl) nextIssueStatus = 'pr_opened';
  else if (status === 'blocked') nextIssueStatus = 'pending_review';
  else if (status === 'succeeded' && run.dry_run) nextIssueStatus = 'approved';

  await db.query(
    `UPDATE bug_issues
        SET status = $2,
            pr_url = CASE WHEN $3 <> '' THEN $3 ELSE pr_url END,
            pr_branch = CASE WHEN $4 <> '' THEN $4 ELSE pr_branch END
      WHERE id = $1`,
    [run.issue_id, nextIssueStatus, prUrl, branchName],
  );
  return { id: runId, status, issueStatus: nextIssueStatus, prUrl };
}

export async function upsertSourceMap(db, { release, fileName, mapContent }) {
  const cleanRelease = String(release ?? '')
    .trim()
    .slice(0, 64);
  const cleanFile = String(fileName ?? '')
    .trim()
    .slice(0, 200);
  const content = String(mapContent ?? '');
  if (!cleanRelease || !cleanFile || !content)
    throw fail(400, '缺少 release、fileName 或 mapContent。');
  await db.query(
    `INSERT INTO bug_sourcemaps(release, file_name, map_content, uploaded_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (release, file_name) DO UPDATE SET
       map_content = EXCLUDED.map_content,
       uploaded_at = NOW()`,
    [cleanRelease, cleanFile, content],
  );
  return { release: cleanRelease, fileName: cleanFile, bytes: content.length };
}

/** Reaps stuck repair runs (> 45 min) and optionally auto-dispatches approved bugs. */
export async function runAutoBugMaintenance(db, now = new Date()) {
  const staleCutoff = new Date(now.getTime() - 45 * 60_000);
  const stale = await db.query(
    `UPDATE bug_repair_runs
        SET status = 'failed',
            error_message = '修复任务执行超时（超过 45 分钟未回报结果）',
            finished_at = NOW()
      WHERE status = 'running' AND started_at < $1
      RETURNING issue_id`,
    [staleCutoff],
  );
  for (const row of stale.rows) {
    await db.query(
      `UPDATE bug_issues SET status = 'approved' WHERE id = $1 AND status = 'repairing'`,
      [row.issue_id],
    );
  }

  const settings = await getBugSettings(db);
  if (settings.autoDispatchEnabled) {
    const chinaHourMin = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
    if (chinaHourMin >= settings.autoDispatchTime) {
      await dispatchApprovedBugs(db, { adminId: null }, now);
    }
  }
  return { reaped: stale.rows.length };
}
