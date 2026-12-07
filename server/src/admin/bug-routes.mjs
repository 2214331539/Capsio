// Admin API routes for the Capsio Bug Center (/admin/api/bugs/*).
// Every mutating operation writes to `admin_audit` via `ctx.record`.

import { body, fail, send } from '../http.mjs';
import {
  approveBug,
  batchUpdateBugs,
  cancelRepairRun,
  createWorker,
  dispatchApprovedBugs,
  getBugDetail,
  getBugSettings,
  getRepairRun,
  listBugs,
  listRepairRuns,
  listWorkers,
  revokeWorker,
  saveBugSettings,
  setBugStatus,
} from '../autobug/store.mjs';

export async function handleBugAdmin(request, response, ctx, path, url) {
  if (path !== '/bugs' && !path.startsWith('/bugs/')) return false;
  const { db, admin, record } = ctx;
  const method = request.method;

  if (method === 'GET' && path === '/bugs') {
    const data = await listBugs(db, Object.fromEntries(url.searchParams));
    send(response, 200, data);
    return true;
  }

  if (method === 'GET' && path === '/bugs/settings') {
    const settings = await getBugSettings(db);
    send(response, 200, { settings });
    return true;
  }

  if (method === 'POST' && path === '/bugs/settings') {
    const input = await body(request, 32_768);
    const { before, after } = await saveBugSettings(db, input, admin.id);
    await record({
      action: '修改 Bug 中心策略',
      targetType: 'autobug',
      targetId: 'settings',
      target: `晚间审批 ${after.reviewTime} · 每日上限 ${after.dailyRepairLimit}`,
      before: {
        reviewTime: before.reviewTime,
        dailyRepairLimit: before.dailyRepairLimit,
        defaultRunner: before.defaultRunner,
      },
      after: {
        reviewTime: after.reviewTime,
        dailyRepairLimit: after.dailyRepairLimit,
        defaultRunner: after.defaultRunner,
      },
    });
    send(response, 200, { ok: true, settings: after });
    return true;
  }

  if (method === 'GET' && path === '/bugs/workers') {
    send(response, 200, await listWorkers(db));
    return true;
  }

  if (method === 'POST' && path === '/bugs/workers') {
    const input = await body(request, 4096);
    const created = await createWorker(db, { name: input?.name, adminId: admin.id });
    await record({
      action: '创建 AutoBug Worker 令牌',
      targetType: 'autobug_worker',
      targetId: created.id,
      target: created.name,
    });
    send(response, 201, { worker: created });
    return true;
  }

  const workerMatch = path.match(/^\/bugs\/workers\/([a-zA-Z0-9_-]+)$/);
  if (method === 'DELETE' && workerMatch) {
    const revoked = await revokeWorker(db, workerMatch[1]);
    await record({
      action: '吊销 AutoBug Worker 令牌',
      targetType: 'autobug_worker',
      targetId: revoked.id,
      target: revoked.name,
    });
    send(response, 200, { ok: true });
    return true;
  }

  if (method === 'GET' && path === '/bugs/runs') {
    send(response, 200, await listRepairRuns(db, Object.fromEntries(url.searchParams)));
    return true;
  }

  const runDetailMatch = path.match(/^\/bugs\/runs\/([a-zA-Z0-9_-]+)$/);
  if (method === 'GET' && runDetailMatch) {
    const run = await getRepairRun(db, runDetailMatch[1]);
    if (!run) throw fail(404, '修复任务不存在。');
    send(response, 200, { run });
    return true;
  }

  const runCancelMatch = path.match(/^\/bugs\/runs\/([a-zA-Z0-9_-]+)\/cancel$/);
  if (method === 'POST' && runCancelMatch) {
    const cancelled = await cancelRepairRun(db, runCancelMatch[1]);
    await record({
      action: '取消 Bug 修复任务',
      targetType: 'autobug_run',
      targetId: cancelled.id,
      target: cancelled.issue_id,
    });
    send(response, 200, { ok: true });
    return true;
  }

  if (method === 'POST' && path === '/bugs/batch') {
    const input = await body(request, 32_768);
    const outcome = await batchUpdateBugs(db, { ...input, adminId: admin.id });
    const labels = {
      approve: '批量批准 Bug',
      approve_and_dispatch: '批量批准并派发修复',
      ignore: '批量忽略 Bug',
      resolve: '批量标记 Bug 已解决',
      reopen: '批量重新打开 Bug',
    };
    await record({
      action: labels[input?.action] ?? '批量操作 Bug',
      targetType: 'autobug',
      target: `${outcome.count} 条 Bug`,
      after: { action: input?.action, count: outcome.count },
    });
    send(response, 200, { ok: true, ...outcome });
    return true;
  }

  if (method === 'POST' && path === '/bugs/dispatch') {
    const input = await body(request, 4096);
    const outcome = await dispatchApprovedBugs(db, { adminId: admin.id, limit: input?.limit });
    if (outcome.dispatched.length) {
      await record({
        action: '派发已批准 Bug 修复队列',
        targetType: 'autobug',
        target: `${outcome.dispatched.length} 条任务`,
        after: { runs: outcome.dispatched.map((item) => item.runId) },
      });
    }
    send(response, 200, { ok: true, ...outcome });
    return true;
  }

  const detailMatch = path.match(/^\/bugs\/([a-zA-Z0-9_-]+)$/);
  if (method === 'GET' && detailMatch) {
    const detail = await getBugDetail(db, detailMatch[1]);
    if (!detail) throw fail(404, 'Bug 不存在。');
    send(response, 200, detail);
    return true;
  }

  const approveMatch = path.match(/^\/bugs\/([a-zA-Z0-9_-]+)\/approve$/);
  if (method === 'POST' && approveMatch) {
    const input = await body(request, 16_384);
    const result = await approveBug(db, approveMatch[1], { ...input, adminId: admin.id });
    await record({
      action: input?.dispatchNow ? '批准并派发 Bug 修复' : '批准 Bug 待修复',
      targetType: 'autobug',
      targetId: result.id,
      target: result.title.slice(0, 80),
      after: {
        status: result.status,
        runner: input?.runner || undefined,
        dryRun: Boolean(input?.dryRun),
        snapshotHash: result.snapshotHash,
      },
    });
    send(response, 200, { ok: true, ...result });
    return true;
  }

  const statusMatch = path.match(/^\/bugs\/([a-zA-Z0-9_-]+)\/status$/);
  if (method === 'POST' && statusMatch) {
    const input = await body(request, 4096);
    const updated = await setBugStatus(db, statusMatch[1], input?.status);
    await record({
      action: `更新 Bug 状态为 ${updated.status}`,
      targetType: 'autobug',
      targetId: updated.id,
      target: updated.title.slice(0, 80),
      after: { status: updated.status },
    });
    send(response, 200, { ok: true, issue: updated });
    return true;
  }

  return false;
}
