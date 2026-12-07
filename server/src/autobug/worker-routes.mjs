// Scoped HTTPS endpoints for local Pull Workers and CI source-map uploads.
// All routes require an active `cbw_*` Worker Bearer token from `bug_workers`.

import { body, send } from '../http.mjs';
import {
  appendRunLogs,
  authenticateWorker,
  claimNextRun,
  completeRun,
  heartbeatWorker,
  upsertSourceMap,
} from './store.mjs';

export async function handleBugWorker(request, response, { db }, path) {
  if (!path.startsWith('/v1/autobug/')) return false;

  const worker = await authenticateWorker(db, request);

  if (request.method === 'POST' && path === '/v1/autobug/worker/heartbeat') {
    const input = await body(request, 16_384);
    await heartbeatWorker(db, worker.id, input);
    send(response, 200, { ok: true, workerId: worker.id, name: worker.name });
    return true;
  }

  if (request.method === 'POST' && path === '/v1/autobug/worker/claim') {
    const input = await body(request, 16_384);
    await heartbeatWorker(db, worker.id, input);
    const job = await claimNextRun(db, worker);
    send(response, 200, { job });
    return true;
  }

  const logMatch = path.match(/^\/v1\/autobug\/worker\/runs\/([a-zA-Z0-9_-]+)\/log$/);
  if (request.method === 'POST' && logMatch) {
    const input = await body(request, 65_536);
    await appendRunLogs(db, logMatch[1], worker.id, input?.entries ?? []);
    send(response, 200, { ok: true });
    return true;
  }

  const completeMatch = path.match(/^\/v1\/autobug\/worker\/runs\/([a-zA-Z0-9_-]+)\/complete$/);
  if (request.method === 'POST' && completeMatch) {
    const input = await body(request, 131_072);
    const outcome = await completeRun(db, completeMatch[1], worker.id, input);
    send(response, 200, outcome);
    return true;
  }

  if (request.method === 'POST' && path === '/v1/autobug/sourcemaps') {
    const input = await body(request, 8 * 1024 * 1024);
    const saved = await upsertSourceMap(db, input);
    send(response, 200, { ok: true, ...saved });
    return true;
  }

  return false;
}
