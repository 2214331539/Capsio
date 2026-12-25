// AutoBug pull-worker registry, job claiming, log streaming, sourcemaps, and maintenance.

import crypto from 'node:crypto';
import { withTransaction } from '../db.mjs';
import { bearer, fail } from '../http.mjs';
import { scrubText } from './sanitize.mjs';
import { getBugSettings, idOf, runView, sha256 } from './shared.mjs';
import { dispatchApprovedBugs, getBugDetail } from './workflow.mjs';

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
