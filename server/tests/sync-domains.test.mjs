import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDomains, pullEntities, pushEntities } from '../src/sync.mjs';

test('parseDomains validates, deduplicates, and preserves backward-compatible null', () => {
  assert.equal(parseDomains(null), null);
  assert.equal(parseDomains(''), null);
  assert.equal(parseDomains('unknown,invalid'), null);
  assert.deepEqual(parseDomains('library,doc,library,bogus,project'), [
    'library',
    'doc',
    'project',
  ]);
  assert.deepEqual(parseDomains(['record', 'experiment']), ['record', 'experiment']);
});

test('pullEntities scopes SQL query when domains are provided and advances nextSince to ceiling', async () => {
  const queries = [];
  const fakeDb = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM projects')) {
        return { rows: [{ change_seq: '42' }] };
      }
      return {
        rows: [
          {
            domain: 'library',
            path: 'paper.pdf',
            revision: 1,
            change_seq: '10',
            deleted: false,
            hash: 'a'.repeat(64),
            size_bytes: '1234',
            blob_id: 'blob-1',
            content: null,
            updated_by: 'u1',
            device_id: 'd1',
            updated_at: '2026-12-04T00:00:00Z',
          },
        ],
      };
    },
  };

  const page = await pullEntities(fakeDb, 'proj-1', 0, 100, 'library,doc');
  assert.equal(page.entities.length, 1);
  assert.equal(page.entities[0].domain, 'library');
  assert.equal(page.hasMore, false);
  assert.equal(page.nextSince, 42);
  assert.equal(page.changeSeq, 42);
  assert.match(queries[1].sql, /domain = ANY\(\$4::text\[\]\)/);
  assert.deepEqual(queries[1].params, ['proj-1', 0, 42, ['library', 'doc'], 101]);
});

test('pullEntities omits domain filter when domains is null', async () => {
  const queries = [];
  const fakeDb = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM projects')) {
        return { rows: [{ change_seq: '5' }] };
      }
      return { rows: [] };
    },
  };

  const page = await pullEntities(fakeDb, 'proj-1', 3, 50, null);
  assert.equal(page.nextSince, 3);
  assert.equal(page.hasMore, false);
  assert.doesNotMatch(queries[1].sql, /domain = ANY/);
});

test('pushEntities rejects ahead baseRevision by default, accepts in recovery mode, and still rejects stale revisions', async () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const hashC = 'c'.repeat(64);
  function makeFakeClient(serverRevision = 3) {
    const writes = [];
    const client = {
      writes,
      async query(sql, params) {
        if (sql.includes('SELECT change_seq FROM projects')) {
          return { rows: [{ change_seq: '10' }] };
        }
        if (sql.includes('SELECT * FROM sync_entities')) {
          return {
            rows: [
              {
                project_id: 'proj-1',
                domain: 'record',
                path: 'note-1',
                revision: serverRevision,
                change_seq: '10',
                deleted: false,
                hash: hashA,
                size_bytes: null,
                blob_id: null,
                content: { body: 'old' },
                updated_by: 'u1',
                device_id: 'd1',
                updated_at: '2026-12-12T00:00:00Z',
              },
            ],
          };
        }
        writes.push({ sql, params });
        return { rows: [] };
      },
    };
    return client;
  }

  // Default mode: ahead baseRevision (5 > 3) is rejected as conflict.
  const strict = makeFakeClient(3);
  const strictRes = await pushEntities(strict, 'proj-1', 'u1', 'owner', {
    deviceId: 'dev-1',
    changes: [
      {
        domain: 'record',
        path: 'note-1',
        baseRevision: 5,
        hash: hashB,
        content: { body: 'newer' },
      },
    ],
  });
  assert.equal(strictRes.accepted.length, 0);
  assert.equal(strictRes.rejected.length, 1);
  assert.equal(strictRes.rejected[0].conflict, true);
  assert.equal(strictRes.rejected[0].serverRevision, 3);

  // Recovery mode: ahead baseRevision (5 > 3) is accepted, archives old version, advances revision to 6.
  const recovery = makeFakeClient(3);
  const recRes = await pushEntities(
    recovery,
    'proj-1',
    'u1',
    'owner',
    {
      deviceId: 'dev-1',
      changes: [
        {
          domain: 'record',
          path: 'note-1',
          baseRevision: 5,
          hash: hashB,
          content: { body: 'newer' },
        },
      ],
    },
    { allowAheadRevision: true },
  );
  assert.equal(recRes.rejected.length, 0);
  assert.equal(recRes.accepted.length, 1);
  assert.equal(recRes.accepted[0].revision, 6);
  assert.equal(recRes.accepted[0].changeSeq, 11);
  assert.ok(recovery.writes.some((w) => w.sql.includes('INSERT INTO sync_entity_versions')));
  const upsert = recovery.writes.find((w) => w.sql.includes('INSERT INTO sync_entities'));
  assert.equal(upsert.params[3], 6);

  // Recovery mode STILL rejects stale baseRevision (1 < 3) as conflict.
  const stale = makeFakeClient(3);
  const staleRes = await pushEntities(
    stale,
    'proj-1',
    'u1',
    'owner',
    {
      deviceId: 'dev-2',
      changes: [
        {
          domain: 'record',
          path: 'note-1',
          baseRevision: 1,
          hash: hashC,
          content: { body: 'stale' },
        },
      ],
    },
    { allowAheadRevision: true },
  );
  assert.equal(staleRes.accepted.length, 0);
  assert.equal(staleRes.rejected.length, 1);
  assert.equal(staleRes.rejected[0].conflict, true);
});
