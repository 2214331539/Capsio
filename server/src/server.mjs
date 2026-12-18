import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { readConfig, assertProductionConfig } from './config.mjs';
import { createDb, initDb } from './db.mjs';
import { handleOpenAlex } from './openalex.mjs';
import { body, clientAddress, send } from './http.mjs';
import { caller } from './auth.mjs';
import { handleBilling } from './billing/routes.mjs';
import { importFromEnvironment } from './billing/models.mjs';
import { handleAdmin } from './admin/routes.mjs';
import { startJobs } from './jobs.mjs';
import { clientPolicy, requireSupportedClient } from './client-policy.mjs';
import { recordError } from './errors.mjs';
import { recordBugFeedback, recordServerError } from './autobug/store.mjs';
import { handleBugWorker } from './autobug/worker-routes.mjs';
import { handleAccount, handlePublicAuth } from './routes/auth.mjs';
import { handleProjects } from './routes/projects.mjs';
import { handleBlobs } from './routes/blobs.mjs';

function cors(response) {
  response.setHeader('access-control-allow-origin', '*');
  response.setHeader(
    'access-control-allow-headers',
    'authorization, content-type, x-capsio-version, x-capsio-background',
  );
  response.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
}

async function handle(request, response, context) {
  const { config, db } = context;
  let url;
  try {
    url = new URL(request.url, 'http://localhost');
  } catch {
    return send(response, 400, { error: '请求地址无效。' });
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  // The admin pages are same-origin only: no CORS headers for them. They need the
  // raw path, where "/admin" and "/admin/" differ.
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/'))
    return handleAdmin(request, response, context, url.pathname, url);
  cors(response);
  if (request.method === 'OPTIONS') return send(response, 204, '');
  try {
    if (request.method === 'GET' && path === '/v1/health') {
      await db.query('SELECT 1');
      return send(response, 200, { ok: true, service: 'capsio-collaboration', database: 'ok' });
    }
    if (request.method === 'GET' && path === '/v1/client-policy')
      return send(response, 200, clientPolicy(config));
    // Before the version check: an outdated app's errors and feedback still help.
    if (request.method === 'POST' && path === '/v1/errors') {
      const input = await body(request, 128_000);
      await recordError(db, config, request, clientAddress(request, config), input);
      return send(response, 202, { accepted: true });
    }
    if (request.method === 'POST' && path === '/v1/feedback') {
      const input = await body(request, 3 * 1024 * 1024);
      const saved = await recordBugFeedback(
        db,
        config,
        request,
        clientAddress(request, config),
        input,
      );
      return send(response, 201, { accepted: true, ...saved });
    }
    if (await handleBugWorker(request, response, context, path)) return;
    requireSupportedClient(request, config);
    if (await handlePublicAuth(request, response, context, path)) return;
    if (await handleBilling(request, response, context, path, url)) return;

    const user = await caller(request, context);
    if (await handleOpenAlex(request, response, context, path, url, user)) return;
    if (await handleAccount(request, response, context, path, user)) return;
    if (await handleProjects(request, response, context, path, url, user)) return;
    if (await handleBlobs(request, response, context, path, user)) return;
    return send(response, 404, { error: 'not_found' });
  } catch (error) {
    const status = Number(error?.status) || (error?.code === '23505' ? 409 : 500);
    if (status >= 500) void recordServerError(db, error, { method: request.method, path });
    return sendError(response, error);
  }
}

/** Turns a thrown error into a JSON answer; `code` is set for errors the app tells apart. */
export function sendError(response, error) {
  const status = Number(error?.status) || (error?.code === '23505' ? 409 : 500);
  if (status >= 500) console.error(error);
  if (response.headersSent) return response.end();
  const code =
    typeof error?.code === 'string' && /^[a-z_]+$/.test(error.code) ? error.code : undefined;
  // A rate limit says when to come back, so clients can wait instead of failing.
  const retryAfter = Number.isInteger(error?.retryAfter) ? error.retryAfter : undefined;
  const safeMessage =
    status >= 500 && !error?.expose ? '服务器内部错误。' : (error?.message ?? '服务器内部错误。');
  return send(
    response,
    status,
    {
      error: safeMessage,
      ...(code ? { code } : {}),
      ...(retryAfter ? { retryAfter } : {}),
    },
    retryAfter ? { 'retry-after': String(retryAfter) } : {},
  );
}

export function createServer(config, db) {
  return http.createServer((request, response) => {
    // Nothing a request does may end the process: an unhandled rejection would.
    handle(request, response, { config, db }).catch((error) => sendError(response, error));
  });
}

// Run when started directly (node src/server.mjs); tests import createServer instead.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = readConfig();
  if (config.production) assertProductionConfig(config);
  const db = createDb(config);
  await initDb(db);
  if (await importFromEnvironment(db, config))
    console.log(
      'Imported the OFFICIAL_MODEL_* settings as a channel; set prices in /admin to list its models.',
    );
  const stopJobs = startJobs(db, config);
  const server = createServer(config, db);
  server.listen(config.port, config.host, () => {
    console.log(`Capsio collaboration server listening on ${config.host}:${config.port}`);
  });
  const close = async () => {
    stopJobs();
    await new Promise((resolve) => server.close(() => resolve()));
    await db.end();
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}
