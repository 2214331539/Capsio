import test from 'node:test';
import assert from 'node:assert/strict';
import { purgeExpiredRecords, reapPendingBlobs } from '../src/jobs.mjs';

const ossConfig = {
  oss: {
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'scientify-files',
    accessKeyId: 'key-id',
    accessKeySecret: 'secret',
    urlTtl: 900,
  },
};

test('reapPendingBlobs deletes stale uncompleted blobs from OSS and skips transient OSS errors', async () => {
  const originalFetch = globalThis.fetch;
  const deletedKeys = [];
  const markedDeleted = [];
  const staleRows = [
    { id: 'b-ok', object_key: 'projects/p1/blobs/aaa' },
    { id: 'b-404', object_key: 'projects/p1/blobs/bbb' },
    { id: 'b-fail', object_key: 'projects/p1/blobs/ccc' },
  ];
  const db = {
    async query(sql, params) {
      if (sql.includes('SELECT b.id, b.object_key')) return { rows: staleRows };
      if (sql.includes("UPDATE blobs SET status = 'deleted'")) {
        markedDeleted.push(params[0]);
        return { rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, 'DELETE');
    const path = new URL(String(url)).pathname.slice(1);
    deletedKeys.push(path);
    if (path.endsWith('/aaa')) return new Response(null, { status: 204 });
    if (path.endsWith('/bbb')) return new Response(null, { status: 404 });
    return new Response(null, { status: 500 });
  };
  try {
    const count = await reapPendingBlobs(db, ossConfig, new Date('2026-12-01T12:00:00Z'));
    assert.equal(count, 2);
    assert.deepEqual(deletedKeys, [
      'projects/p1/blobs/aaa',
      'projects/p1/blobs/bbb',
      'projects/p1/blobs/ccc',
    ]);
    assert.deepEqual(markedDeleted, ['b-ok', 'b-404']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reapPendingBlobs still marks database rows deleted when OSS is unconfigured in tests', async () => {
  const marked = [];
  const db = {
    async query(sql, params) {
      if (sql.includes('SELECT b.id, b.object_key')) {
        return { rows: [{ id: 'b-1', object_key: 'projects/p1/blobs/111' }] };
      }
      if (sql.includes("UPDATE blobs SET status = 'deleted'")) {
        marked.push(params[0]);
        return { rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const count = await reapPendingBlobs(db, null, new Date('2026-12-01T12:00:00Z'));
  assert.equal(count, 1);
  assert.deepEqual(marked, ['b-1']);
});

test('purgeExpiredRecords cleans expired admin_sessions, refresh_tokens, auth_codes, and 90d bug_events', async () => {
  const executed = [];
  const db = {
    async query(sql) {
      executed.push(sql);
      return { rows: [], rowCount: 0 };
    },
  };
  await purgeExpiredRecords(db, new Date('2026-12-18T00:00:00Z'));
  assert.ok(executed.some((sql) => sql.includes('DELETE FROM admin_sessions')));
  assert.ok(executed.some((sql) => sql.includes('DELETE FROM refresh_tokens')));
  assert.ok(executed.some((sql) => sql.includes('DELETE FROM auth_codes')));
  assert.ok(executed.some((sql) => sql.includes('DELETE FROM bug_events')));
});
