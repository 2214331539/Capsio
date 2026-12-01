// Desktop authentication, token refresh, profile, and support-contact routes.

import crypto from 'node:crypto';
import { withTransaction } from '../db.mjs';
import { hashSecret, signToken, verifyToken } from '../jwt.mjs';
import { normalizePhone } from '../sms.mjs';
import { body, clientAddress, send } from '../http.mjs';
import { requireActive } from '../auth.mjs';
import {
  authenticateCode,
  checkPassword,
  clearPasswordFailures,
  guardPassword,
  hashPassword,
  notePasswordFailure,
  passwordMatches,
  sendCode,
} from '../signin.mjs';

const uuid = () => crypto.randomUUID();

function issueTokens(config, user) {
  const accessToken = signToken(
    { sub: user.id, phone: user.phone, tokenType: 'access' },
    config.jwtSecret,
    config.accessTokenTtl,
    config.jwtIssuer,
  );
  const refreshToken = signToken(
    { sub: user.id, phone: user.phone, tokenType: 'refresh', nonce: uuid() },
    config.jwtSecret,
    config.refreshTokenTtl,
    config.jwtIssuer,
  );
  return { accessToken, refreshToken };
}

async function findOrCreateUser(db, phone) {
  const existing = await db.query('SELECT id, phone FROM users WHERE phone = $1', [phone]);
  if (existing.rows[0]) return existing.rows[0];
  const inserted = await db.query(
    `INSERT INTO users(id, phone) VALUES ($1, $2)
     ON CONFLICT (phone) DO NOTHING RETURNING id, phone`,
    [uuid(), phone],
  );
  const user =
    inserted.rows[0] ??
    (await db.query('SELECT id, phone FROM users WHERE phone = $1', [phone])).rows[0];
  if (!user) throw Object.assign(new Error('账号创建失败，请重试。'), { status: 500 });
  return user;
}

/** Joins pending invitations and issues tokens for a signed-in user. */
async function startSession(db, config, user) {
  const phone = user.phone;
  await requireActive(db, user.id);
  await withTransaction(db, async (client) => {
    await client.query(
      `INSERT INTO project_members(project_id, user_id, role)
       SELECT project_id, $1, role FROM project_invitations WHERE phone = $2
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [user.id, phone],
    );
    await client.query('DELETE FROM project_invitations WHERE phone = $1', [phone]);
  });
  const tokens = issueTokens(config, user);
  await db.query(
    "INSERT INTO refresh_tokens(id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 second'))",
    [uuid(), user.id, hashSecret(tokens.refreshToken), config.refreshTokenTtl],
  );
  return { user, ...tokens };
}

async function login(db, config, phone, code) {
  await authenticateCode(db, config, phone, code);
  return startSession(db, config, await findOrCreateUser(db, phone));
}

async function passwordLogin(db, config, phone, password, ip) {
  guardPassword(phone, ip);
  const result = await db.query('SELECT id, phone, password_hash FROM users WHERE phone = $1', [
    phone,
  ]);
  const user = result.rows[0];
  if (user && !user.password_hash)
    throw Object.assign(new Error('这个账号还没有设置密码，请用验证码登录。'), { status: 400 });
  if (!user || !(await passwordMatches(String(password ?? ''), user.password_hash))) {
    notePasswordFailure(phone, ip);
    throw Object.assign(new Error('手机号或密码不正确。'), { status: 400 });
  }
  clearPasswordFailures(phone);
  return startSession(db, config, { id: user.id, phone: user.phone });
}

/** Creates an account with a password; a number that only signed in by SMS gets its password. */
async function register(db, config, phone, code, password) {
  // The slow hash runs only for a right code, so wrong ones cannot tie up the server.
  const plain = checkPassword(password);
  await authenticateCode(db, config, phone, code);
  const secret = await hashPassword(plain);
  const existing = await db.query('SELECT password_hash FROM users WHERE phone = $1', [phone]);
  if (existing.rows[0]?.password_hash)
    throw Object.assign(new Error('这个手机号已经注册，请直接登录。'), { status: 409 });
  const user = await findOrCreateUser(db, phone);
  await db.query('UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1', [
    user.id,
    secret,
  ]);
  return startSession(db, config, user);
}

/** A new password signs out every other device. */
async function resetPassword(db, config, phone, code, password) {
  const plain = checkPassword(password);
  await authenticateCode(db, config, phone, code);
  const secret = await hashPassword(plain);
  const result = await db.query('SELECT id, phone FROM users WHERE phone = $1', [phone]);
  const user = result.rows[0];
  if (!user) throw Object.assign(new Error('这个手机号还没有注册。'), { status: 404 });
  await withTransaction(db, async (client) => {
    await client.query('UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1', [
      user.id,
      secret,
    ]);
    await client.query('DELETE FROM refresh_tokens WHERE user_id = $1', [user.id]);
    await client.query('DELETE FROM admin_sessions WHERE user_id = $1', [user.id]);
  });
  clearPasswordFailures(phone);
  return startSession(db, config, user);
}

/** Public `/v1/auth/*` endpoints that run before bearer authentication. */
export async function handlePublicAuth(request, response, { config, db }, path) {
  if (request.method === 'POST' && path === '/v1/auth/send-code') {
    const input = await body(request, 16_384);
    await sendCode(db, config, normalizePhone(input.phone), clientAddress(request, config));
    send(response, 202, { accepted: true });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/auth/login') {
    const input = await body(request, 16_384);
    const result = await login(
      db,
      config,
      normalizePhone(input.phone),
      String(input.code ?? '').trim(),
    );
    send(response, 200, result);
    return true;
  }
  if (request.method === 'POST' && path === '/v1/auth/password-login') {
    const input = await body(request, 16_384);
    send(
      response,
      200,
      await passwordLogin(
        db,
        config,
        normalizePhone(input.phone),
        input.password,
        clientAddress(request, config),
      ),
    );
    return true;
  }
  if (request.method === 'POST' && path === '/v1/auth/register') {
    const input = await body(request, 16_384);
    const phone = normalizePhone(input.phone);
    send(
      response,
      200,
      await register(db, config, phone, String(input.code ?? '').trim(), input.password),
    );
    return true;
  }
  if (request.method === 'POST' && path === '/v1/auth/reset-password') {
    const input = await body(request, 16_384);
    const phone = normalizePhone(input.phone);
    send(
      response,
      200,
      await resetPassword(db, config, phone, String(input.code ?? '').trim(), input.password),
    );
    return true;
  }
  if (request.method === 'POST' && path === '/v1/auth/refresh') {
    const input = await body(request, 16_384);
    let payload;
    try {
      payload = verifyToken(input.refreshToken, config.jwtSecret, config.jwtIssuer);
    } catch {
      // Expired or not ours: the app signs in again, which a 500 would not tell it.
      throw Object.assign(new Error('刷新令牌已失效。'), { status: 401 });
    }
    if (payload.tokenType !== 'refresh')
      throw Object.assign(new Error('刷新令牌无效。'), { status: 401 });
    const result = await db.query(
      'SELECT u.id, u.phone FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE r.token_hash = $1 AND r.expires_at > NOW()',
      [hashSecret(input.refreshToken)],
    );
    if (!result.rows[0]) throw Object.assign(new Error('刷新令牌已失效。'), { status: 401 });
    await requireActive(db, result.rows[0].id);
    const tokens = issueTokens(config, result.rows[0]);
    await withTransaction(db, async (client) => {
      // Rotate refresh tokens. A replayed token is rejected after its first use: of two
      // requests with one token, only the one that removes it gets new tokens.
      const removed = await client.query('DELETE FROM refresh_tokens WHERE token_hash = $1', [
        hashSecret(input.refreshToken),
      ]);
      if (!removed.rowCount) throw Object.assign(new Error('刷新令牌已失效。'), { status: 401 });
      await client.query(
        "INSERT INTO refresh_tokens(id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 second'))",
        [uuid(), result.rows[0].id, hashSecret(tokens.refreshToken), config.refreshTokenTtl],
      );
    });
    send(response, 200, { user: result.rows[0], ...tokens });
    return true;
  }
  return false;
}

/** Signed-in profile, support contact, and logout endpoints. */
export async function handleAccount(request, response, { db }, path, user) {
  if (request.method === 'GET' && path === '/v1/me') {
    const result = await db.query('SELECT password_hash, nickname FROM users WHERE id = $1', [
      user.sub,
    ]);
    send(response, 200, {
      id: user.sub,
      phone: user.phone,
      name: result.rows[0]?.nickname ?? '',
      hasPassword: !!result.rows[0]?.password_hash,
    });
    return true;
  }
  if (request.method === 'PATCH' && path === '/v1/me') {
    const input = await body(request, 4096);
    // An empty name goes back to showing the masked phone number.
    const name = String(input.name ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if ([...name].length > 30)
      throw Object.assign(new Error('名字最多 30 个字。'), { status: 400 });
    await db.query('UPDATE users SET nickname = $2, updated_at = NOW() WHERE id = $1', [
      user.sub,
      name || null,
    ]);
    send(response, 200, { id: user.sub, phone: user.phone, name });
    return true;
  }
  // How to reach us to upgrade: the WeChat group QR code from the admin pages.
  if (request.method === 'GET' && path === '/v1/support/contact') {
    const result = await db.query(
      "SELECT value, updated_at FROM app_settings WHERE key = 'wechat_qr'",
    );
    send(response, 200, {
      wechatQr: result.rows[0]?.value ?? null,
      updatedAt: result.rows[0]?.updated_at ?? null,
    });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/auth/logout') {
    const input = await body(request, 16_384);
    if (input.refreshToken) {
      await db.query('DELETE FROM refresh_tokens WHERE token_hash = $1 AND user_id = $2', [
        hashSecret(input.refreshToken),
        user.sub,
      ]);
    }
    send(response, 200, { ok: true });
    return true;
  }
  return false;
}
