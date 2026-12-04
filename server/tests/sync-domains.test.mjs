import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDomains, pullEntities } from '../src/sync.mjs';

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
