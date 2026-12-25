// AutoBug review queries, approval workflow, batch actions, and repair run management.

import { fail } from '../http.mjs';
import { chinaDay } from '../billing/plans.mjs';
import { computeSnapshotHash, scrubText } from './sanitize.mjs';
import {
  VALID_ISSUE_STATUSES,
  VALID_RUNNERS,
  eventView,
  getBugSettings,
  idOf,
  issueView,
  n,
  runView,
} from './shared.mjs';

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
