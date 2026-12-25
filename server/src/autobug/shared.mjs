// Shared AutoBug constants, settings persistence, and row-to-API view mappers.

import crypto from 'node:crypto';
import { fail } from '../http.mjs';
import { maskPhone } from '../admin/queries.mjs';

const SETTINGS_KEY = 'autobug_config';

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

export const idOf = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
export const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const n = (value) => Number(value ?? 0);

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

export function issueView(row) {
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

export function eventView(row) {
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

export function runView(row) {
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
