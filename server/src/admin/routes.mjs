// The admin pages: static files at /admin and their API at /admin/api. Every
// change is written to the audit log with the administrator, before and after.

import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { body, clientAddress, fail, send } from '../http.mjs';
import { normalizePhone } from '../sms.mjs';
import { sendCode } from '../signin.mjs';
import { requireAdmin, resetPassword, signIn, signOut, ROLES } from './session.mjs';
import { auditView, maskPhone, overview, usageReport } from './queries.mjs';
import { audit } from './helpers.mjs';
import { handleUserAdmin } from './user-routes.mjs';
import { handleModelAdmin } from './model-routes.mjs';
import { handleBugAdmin } from './bug-routes.mjs';

export { readModelList, uniqueModelId } from './model-routes.mjs';

const DEFAULT_DIR = fileURLToPath(new URL('../../admin/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
/** Nothing from other sites: scripts, styles and requests stay on this server. */
const CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

async function serveStatic(response, config, path) {
  const root = resolve(config.adminDir || DEFAULT_DIR);
  if (!existsSync(join(root, 'index.html'))) return send(response, 404, { error: 'not_found' });
  if (path === '/admin') {
    response.writeHead(302, { location: '/admin/' });
    return response.end();
  }
  const wanted = decodeURIComponent(path.slice('/admin/'.length)) || 'index.html';
  let file = resolve(root, wanted);
  if (file !== root && !file.startsWith(root + sep)) file = join(root, 'index.html');
  const isFile = await stat(file).then(
    (entry) => entry.isFile(),
    () => false,
  );
  if (!isFile) file = join(root, 'index.html');
  const data = await readFile(file);
  response.writeHead(200, {
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': CSP,
  });
  response.end(data);
}

export async function handleAdmin(request, response, context, path, url) {
  if (!path.startsWith('/admin/api/')) {
    if (request.method !== 'GET') return send(response, 405, { error: 'method_not_allowed' });
    return serveStatic(response, context.config, path).catch((error) =>
      sendAdminError(response, error),
    );
  }
  try {
    await route(
      request,
      response,
      context,
      path.slice('/admin/api'.length).replace(/\/+$/, ''),
      url,
    );
  } catch (error) {
    sendAdminError(response, error);
  }
}

function sendAdminError(response, error) {
  const status = Number(error?.status) || (error?.code === '23505' ? 409 : 500);
  if (status >= 500) console.error(error);
  if (response.headersSent) return response.end();
  const code =
    typeof error?.code === 'string' && /^[a-z_]+$/.test(error.code) ? error.code : undefined;
  send(response, status, {
    error: status >= 500 ? '服务器内部错误。' : error.message,
    ...(code ? { code } : {}),
  });
}

async function route(request, response, { config, db }, path, url) {
  const method = request.method;
  const ip = clientAddress(request, config);
  if (request.headers['x-capsio-admin'] !== '1') throw fail(403, '请求来源无效。');

  if (method === 'POST' && path === '/send-code') {
    const input = await body(request, 4096);
    const phone = normalizePhone(input.phone);
    // Only administrators get a text (to reset the password); everyone gets the same answer
    // at once, and a refused send (too soon, too many) is only logged, so neither the reply
    // nor its timing tells who the administrators are.
    const admin = await db.query(
      'SELECT 1 FROM users WHERE phone = $1 AND admin_role IS NOT NULL',
      [phone],
    );
    if (admin.rows[0])
      sendCode(db, config, phone, ip).catch((error) =>
        console.warn('admin send-code', error.message),
      );
    return send(response, 202, { accepted: true });
  }
  if (method === 'POST' && (path === '/login' || path === '/reset-password')) {
    const input = await body(request, 4096);
    const phone = normalizePhone(input.phone);
    const reset = path === '/reset-password';
    const { cookie, admin } = reset
      ? await resetPassword(db, config, { phone, code: input.code, password: input.password }, ip)
      : await signIn(db, config, { phone, password: input.password }, ip);
    await audit(db, admin, request, config, { action: reset ? '用验证码重设密码' : '登录后台' });
    return send(
      response,
      200,
      { admin: { phone: maskPhone(admin.phone), role: admin.role, roleName: ROLES[admin.role] } },
      { 'set-cookie': cookie },
    );
  }
  if (method === 'POST' && path === '/logout') {
    return send(response, 200, { ok: true }, { 'set-cookie': await signOut(db, config, request) });
  }

  const write = method !== 'GET';
  const admin = await requireAdmin(db, request, { write });
  const record = (entry) => audit(db, admin, request, config, entry);
  const ctx = { config, db, admin, record };

  if (method === 'GET' && path === '/me')
    return send(response, 200, {
      phone: maskPhone(admin.phone),
      role: admin.role,
      roleName: ROLES[admin.role],
    });
  if (method === 'GET' && path === '/overview') return send(response, 200, await overview(db));
  if (method === 'GET' && path === '/usage')
    return send(response, 200, await usageReport(db, Object.fromEntries(url.searchParams)));

  // The WeChat group QR code the app's upgrade card shows. WeChat renews it weekly.
  if (method === 'GET' && path === '/settings/contact') {
    const result = await db.query(
      "SELECT value, updated_at FROM app_settings WHERE key = 'wechat_qr'",
    );
    return send(response, 200, {
      wechatQr: result.rows[0]?.value ?? null,
      updatedAt: result.rows[0]?.updated_at ?? null,
    });
  }
  if (method === 'POST' && path === '/settings/contact') {
    const input = await body(request, 3 * 1024 * 1024);
    const image = String(input.wechatQr ?? '');
    if (image && !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(image))
      throw fail(400, '请上传 PNG、JPG 或 WebP 图片。');
    if (image.length > 2_800_000) throw fail(400, '图片不能超过 2 MB。');
    if (image)
      await db.query(
        `INSERT INTO app_settings(key, value, updated_by, updated_at) VALUES ('wechat_qr', $1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [image, admin.id],
      );
    else await db.query("DELETE FROM app_settings WHERE key = 'wechat_qr'");
    await record({
      targetType: 'settings',
      targetId: 'wechat_qr',
      target: '微信群二维码',
      action: image ? '更换微信群二维码' : '删除微信群二维码',
    });
    return send(response, 200, { ok: true });
  }

  if (await handleUserAdmin(request, response, ctx, path, url)) return;
  if (await handleModelAdmin(request, response, ctx, path)) return;
  if (await handleBugAdmin(request, response, ctx, path, url)) return;

  if (method === 'GET' && path === '/audit') {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    const result = await db.query('SELECT * FROM admin_audit ORDER BY created_at DESC LIMIT $1', [
      limit,
    ]);
    return send(response, 200, { entries: result.rows.map(auditView) });
  }
  if (method === 'GET' && path === '/errors') {
    const all = url.searchParams.get('all') === '1';
    const result = await db.query(
      `SELECT e.*, u.phone, u.nickname,
              (SELECT COUNT(*) FROM client_error_devices d WHERE d.fingerprint = e.fingerprint) AS devices
         FROM client_errors e LEFT JOIN users u ON u.id = e.last_user_id
        WHERE $1 OR e.resolved_at IS NULL
        ORDER BY e.last_at DESC LIMIT 200`,
      [all],
    );
    return send(response, 200, {
      all,
      errors: result.rows.map((row) => ({
        id: row.fingerprint,
        message: row.message,
        stack: row.stack,
        source: row.source,
        page: row.page,
        version: row.version,
        platform: row.platform,
        count: Number(row.count),
        devices: Number(row.devices),
        user: row.last_user_id ? row.nickname || maskPhone(row.phone) : '',
        userId: row.last_user_id,
        firstAt: row.first_at,
        lastAt: row.last_at,
        resolved: !!row.resolved_at,
      })),
    });
  }
  const errorMatch = path.match(/^\/errors\/([0-9a-f]{32})\/resolve$/);
  if (method === 'POST' && errorMatch) {
    const result = await db.query(
      'UPDATE client_errors SET resolved_at = NOW() WHERE fingerprint = $1 AND resolved_at IS NULL RETURNING message',
      [errorMatch[1]],
    );
    if (result.rows[0])
      await record({
        action: '标记错误已处理',
        targetType: 'errors',
        targetId: errorMatch[1],
        target: result.rows[0].message.slice(0, 80),
      });
    return send(response, 200, { ok: true });
  }
  throw fail(404, '未知接口。');
}
