import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.mjs';
import { assertTranslationRequest } from '../src/billing/proxy.mjs';
import { signToken } from '../src/jwt.mjs';

const config = {
  host: '127.0.0.1',
  port: 0,
  trustProxy: false,
  production: false,
  jwtSecret: 's'.repeat(40),
  jwtIssuer: 'capsio-test',
  accessTokenTtl: 900,
  refreshTokenTtl: 3600,
  minClientVersion: '0.1.0',
  oss: {},
  sms: { dryRun: true, developmentCode: '123456', developmentPhones: [] },
  officialModel: { models: [], maxBodyBytes: 4_194_304 },
};

async function withServer(db, run) {
  const server = createServer(config, db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('server routes dispatch health, client-policy, auth guards, account, projects, blobs, and admin headers', async () => {
  const db = {
    async query(sql) {
      if (sql.includes('SELECT status, disabled_reason FROM users'))
        return { rows: [{ status: 'active', disabled_reason: '' }], rowCount: 1 };
      if (sql.includes('SELECT password_hash, nickname FROM users'))
        return { rows: [{ password_hash: 'hash', nickname: 'Ada' }], rowCount: 1 };
      if (sql.includes('FROM projects p JOIN project_members m')) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT project_id FROM blobs')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  const token = signToken(
    { sub: 'user-1', phone: '13800138000', tokenType: 'access' },
    config.jwtSecret,
    config.accessTokenTtl,
    config.jwtIssuer,
  );

  await withServer(db, async (base) => {
    const health = await fetch(`${base}/v1/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const policy = await fetch(`${base}/v1/client-policy`);
    assert.equal(policy.status, 200);
    assert.ok(Array.isArray((await policy.json()).syncDomains));

    const badRefresh = await fetch(`${base}/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'not-a-jwt' }),
    });
    assert.equal(badRefresh.status, 401);

    const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), {
      id: 'user-1',
      phone: '13800138000',
      name: 'Ada',
      hasPassword: true,
    });

    const projects = await fetch(`${base}/v1/projects`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(projects.status, 200);
    assert.deepEqual(await projects.json(), { projects: [] });

    const missingBlob = await fetch(`${base}/v1/blobs/missing-blob`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(missingBlob.status, 404);

    const adminWithoutHeader = await fetch(`${base}/admin/api/overview`);
    assert.equal(adminWithoutHeader.status, 403);

    const preflight = await fetch(`${base}/v1/projects`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /PATCH/);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-capsio-version/);
  });
});

test('500 errors scrub internal database details while assertTranslationRequest blocks non-translation abuse', async () => {
  const failingDb = {
    async query() {
      throw new Error('FATAL: password authentication failed for user "postgres"');
    },
  };
  await withServer(failingDb, async (base) => {
    const res = await fetch(`${base}/v1/health`);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, '服务器内部错误。');
    assert.ok(!body.error.includes('postgres'));
  });

  // Legitimate single-turn translation payloads pass.
  assert.doesNotThrow(() =>
    assertTranslationRequest({
      messages: [
        { role: 'system', content: 'Translate to Chinese.' },
        { role: 'user', content: 'Hello world' },
      ],
    }),
  );

  // Tool calls, multi-turn chats, assistant turns, and image inputs are blocked on the 600 RPM translation lane.
  assert.throws(
    () => assertTranslationRequest({ tools: [{ type: 'function', function: { name: 'exec' } }] }),
    (err) => err?.status === 400 && err?.code === 'translation_only_endpoint',
  );
  assert.throws(
    () =>
      assertTranslationRequest({
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
          { role: 'user', content: 'write code' },
        ],
      }),
    (err) => err?.status === 400 && err?.code === 'translation_only_endpoint',
  );
  assert.throws(
    () =>
      assertTranslationRequest({
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:...' } }] },
        ],
      }),
    (err) => err?.status === 400 && err?.code === 'translation_only_endpoint',
  );
});
