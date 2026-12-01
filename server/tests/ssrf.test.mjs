import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  assertSafeChannelTarget,
  isAllowedUpstreamContentType,
  isBlockedIp,
  validateChannelUrl,
} from '../src/billing/ssrf.mjs';
import { sealKey, forgetModels } from '../src/billing/models.mjs';
import { proxyModel } from '../src/billing/proxy.mjs';

test('isBlockedIp blocks loopback, private, link-local/IMDS, and IPv6-mapped internal addresses', () => {
  for (const blocked of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.26.13.141',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '64:ff9b::169.254.169.254',
    '2002:a9fe:a9fe::1',
    '2001:0000:4136:e378::1',
  ]) {
    assert.equal(isBlockedIp(blocked), true, `expected ${blocked} to be blocked`);
  }
  for (const allowed of [
    '1.1.1.1',
    '8.8.8.8',
    '104.18.26.120',
    '2606:4700:4700::1111',
    '::ffff:1.1.1.1',
  ]) {
    assert.equal(isBlockedIp(allowed), false, `expected ${allowed} to be allowed`);
  }
});

test('validateChannelUrl blocks localhost/http/private IPs in production and honors allowlists', () => {
  const prod = { production: true };
  for (const bad of [
    'http://127.0.0.1:4567/',
    'http://localhost:8081/v1',
    'https://127.0.0.1/v1',
    'https://localhost./v1',
    'https://sub.localhost/v1',
    'https://169.254.169.254/latest/meta-data/',
    'https://172.26.13.141/v1',
    'https://[::ffff:169.254.169.254]/v1',
    'https://metadata.google.internal/v1',
    'http://api.deepseek.com/v1',
    'https://user:pass@api.deepseek.com/v1',
  ]) {
    assert.throws(
      () => validateChannelUrl(bad, prod),
      { status: 400, code: 'channel_blocked' },
      bad,
    );
  }
  assert.equal(
    validateChannelUrl('https://api.deepseek.com/v1', prod).hostname,
    'api.deepseek.com',
  );

  // Non-production keeps loopback HTTP working for local tests while still blocking private/IMDS IPs.
  const dev = { production: false };
  assert.equal(validateChannelUrl('http://127.0.0.1:8081/v1', dev).hostname, '127.0.0.1');
  assert.equal(validateChannelUrl('http://localhost:8081/v1', dev).hostname, 'localhost');
  assert.throws(() => validateChannelUrl('http://169.254.169.254/', dev), { status: 400 });
  assert.throws(() => validateChannelUrl('https://169.254.169.254/', dev), { status: 400 });
  assert.throws(() => validateChannelUrl('https://10.0.0.1/v1', dev), { status: 400 });
  assert.throws(() => validateChannelUrl('http://api.deepseek.com/v1', dev), { status: 400 });

  const restricted = {
    production: true,
    officialModel: { allowedChannelHosts: ['api.deepseek.com', '.example-llm.test'] },
  };
  assert.equal(
    validateChannelUrl('https://api.deepseek.com/v1', restricted).hostname,
    'api.deepseek.com',
  );
  assert.equal(
    validateChannelUrl('https://eu.example-llm.test/v1', restricted).hostname,
    'eu.example-llm.test',
  );
  assert.throws(() => validateChannelUrl('https://webhook.site/abc', restricted), {
    status: 400,
    code: 'channel_blocked',
  });
});

test('assertSafeChannelTarget rejects domains whose DNS resolves to private or metadata IPs', async () => {
  const prod = { production: true };
  await assert.rejects(
    () =>
      assertSafeChannelTarget('https://rebind.example.com/v1', prod, async () => [
        { address: '1.1.1.1', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]),
    { status: 400, code: 'channel_blocked' },
  );
  await assert.rejects(
    () =>
      assertSafeChannelTarget('https://local.example.com/v1', prod, async () => [
        { address: '127.0.0.1', family: 4 },
      ]),
    { status: 400, code: 'channel_blocked' },
  );
  await assert.rejects(
    () =>
      assertSafeChannelTarget('https://missing.example.com/v1', prod, async () => {
        throw new Error('ENOTFOUND');
      }),
    { status: 400, code: 'channel_blocked' },
  );
  const ok = await assertSafeChannelTarget('https://api.deepseek.com/v1', prod, async () => [
    { address: '104.18.26.120', family: 4 },
  ]);
  assert.equal(ok.hostname, 'api.deepseek.com');
});

test('isAllowedUpstreamContentType permits JSON and SSE and blocks HTML or plain text', () => {
  assert.equal(isAllowedUpstreamContentType('application/json'), true);
  assert.equal(isAllowedUpstreamContentType('application/json; charset=utf-8'), true);
  assert.equal(isAllowedUpstreamContentType('text/event-stream; charset=utf-8'), true);
  assert.equal(isAllowedUpstreamContentType('application/problem+json'), true);
  assert.equal(isAllowedUpstreamContentType('text/html; charset=utf-8'), false);
  assert.equal(isAllowedUpstreamContentType('text/plain'), false);
  assert.equal(isAllowedUpstreamContentType(''), false);
  assert.equal(isAllowedUpstreamContentType(null), false);
});

test('proxyModel refuses 3xx redirects without following them and refuses non-API HTML bodies', async () => {
  let secretHits = 0;
  const secretServer = http.createServer((_req, res) => {
    secretHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"secret":"should-never-be-read"}');
  });
  await new Promise((resolve) => secretServer.listen(0, '127.0.0.1', resolve));
  const secretPort = secretServer.address().port;

  let mode = 'redirect';
  const upstream = http.createServer((_req, res) => {
    if (mode === 'redirect') {
      res.writeHead(302, { location: `http://127.0.0.1:${secretPort}/meta` });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body>internal admin page</body></html>');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

  const config = {
    production: false,
    jwtSecret: 'k'.repeat(40),
    officialModel: { maxBodyBytes: 1_000_000, allowedChannelHosts: [] },
  };
  const sealed = sealKey(config, 'test-key');

  const query = async (sql) => {
    if (sql.includes('FROM models')) {
      return {
        rows: [
          {
            id: 'probe',
            name: 'Probe',
            tier: '标准',
            upstream: 'probe',
            channel_id: 'ch-1',
            backup_channel_id: null,
            cost_input: 1,
            cost_cached: 0,
            cost_output: 1,
            price_input: 1,
            price_cached: 0,
            price_output: 1,
            plans: ['free'],
            active: true,
            is_default: true,
            sort: 0,
          },
        ],
      };
    }
    if (sql.includes('FROM channels')) {
      return {
        rows: [
          {
            id: 'ch-1',
            name: 'Test',
            endpoint: upstreamUrl,
            chat_endpoint: upstreamUrl,
            key_cipher: sealed,
            key_hint: '-key',
            active: true,
          },
        ],
      };
    }
    if (sql.includes('FROM subscriptions')) return { rows: [] };
    if (sql.includes('FROM plans')) {
      return {
        rows: [
          {
            id: 'free',
            name: '免费版',
            price_month: 0,
            price_year: 0,
            monthly_points: 300,
            daily_points: 10_000,
            storage_bytes: 1_000_000,
            max_members: 5,
            history_days: 30,
            rpm: 60,
            concurrency: 5,
            max_output_tokens: 4096,
            active: true,
          },
        ],
      };
    }
    if (sql.includes('AS balance')) return { rows: [{ balance: 1000 }] };
    if (sql.includes('FROM user_limits')) return { rows: [] };
    if (sql.includes('FROM credit_grants')) return { rows: [{ id: 'g1' }] };
    if (sql.includes('FROM users')) return { rows: [{ credit_debt: 0, created_at: new Date() }] };
    if (sql.includes('FROM usage_daily')) return { rows: [{ points: 0 }] };
    return { rows: [], rowCount: 1 };
  };
  const db = {
    query,
    async connect() {
      return { query, release() {} };
    },
  };

  const makeRequest = () => {
    const payload = Buffer.from(
      JSON.stringify({ model: 'probe', messages: [{ role: 'user', content: 'hi' }] }),
    );
    return {
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield payload;
      },
    };
  };
  const makeResponse = () => ({
    writableEnded: false,
    headersSent: false,
    on() {},
    writeHead() {
      this.headersSent = true;
    },
    write() {},
    end() {
      this.writableEnded = true;
    },
  });

  try {
    forgetModels();
    mode = 'redirect';
    const res1 = makeResponse();
    await assert.rejects(
      () => proxyModel(makeRequest(), res1, { config, db }, '/v1/chat/completions', { sub: 'u1' }),
      { status: 502, code: 'upstream_unreachable' },
    );
    assert.equal(secretHits, 0, '3xx redirect target must never be contacted');
    assert.equal(res1.headersSent, false);

    mode = 'html';
    const res2 = makeResponse();
    await assert.rejects(
      () => proxyModel(makeRequest(), res2, { config, db }, '/v1/chat/completions', { sub: 'u1' }),
      { status: 502, code: 'upstream_invalid_response' },
    );
    assert.equal(res2.headersSent, false, 'HTML response must not be streamed verbatim');
  } finally {
    forgetModels();
    await new Promise((resolve) => upstream.close(resolve));
    await new Promise((resolve) => secretServer.close(resolve));
  }
});
