import { Pool } from 'pg';
import { migrations } from './migrations.mjs';

export const schema = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
CREATE TABLE IF NOT EXISTS auth_codes (
  phone TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  last_sent_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  -- Last sync change number; pushes take the row lock, so numbers commit in order.
  change_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS change_seq BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'reviewer', 'viewer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS project_invitations (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor', 'reviewer', 'viewer')),
  invited_by TEXT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, phone)
);
-- The current state of every synced file and record. A device catches up by
-- reading rows whose change_seq is above its cursor; history is kept apart.
CREATE TABLE IF NOT EXISTS sync_entities (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  path TEXT NOT NULL,
  revision BIGINT NOT NULL,
  change_seq BIGINT NOT NULL,
  deleted BOOLEAN NOT NULL DEFAULT FALSE,
  hash TEXT,
  size_bytes BIGINT,
  blob_id TEXT,
  content JSONB,
  updated_by TEXT NOT NULL REFERENCES users(id),
  device_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, domain, path)
);
CREATE INDEX IF NOT EXISTS sync_entities_project_seq ON sync_entities(project_id, change_seq);
CREATE INDEX IF NOT EXISTS sync_entities_blob_id ON sync_entities(blob_id) WHERE blob_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS sync_entity_versions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  path TEXT NOT NULL,
  revision BIGINT NOT NULL,
  deleted BOOLEAN NOT NULL,
  hash TEXT,
  size_bytes BIGINT,
  blob_id TEXT,
  content JSONB,
  updated_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, domain, path, revision)
);
CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  content_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'deleted')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS blobs_project_hash ON blobs(project_id, sha256);
`;

export function createDb(config) {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax ?? 25,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: config.dbConnectionTimeoutMs ?? 5_000,
    statement_timeout: config.dbStatementTimeoutMs ?? 30_000,
  });
  // An idle connection dropped by the database (a restart) is replaced on the next query;
  // left unhandled, the error would end the process.
  pool.on('error', (error) => console.error('Idle database connection lost:', error.message));
  return pool;
}

export async function initDb(db) {
  await db.query(schema);
  await migrate(db);
}

/** Applies the numbered migrations not yet recorded, each in its own transaction. */
async function migrate(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  for (const migration of migrations) {
    await withTransaction(db, async (client) => {
      // Two processes starting together take turns; the second finds the row.
      await client.query('SELECT pg_advisory_xact_lock(814201)');
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE id = $1', [
        migration.id,
      ]);
      if (done.rows[0]) return;
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations(id, name) VALUES ($1, $2)', [
        migration.id,
        migration.name,
      ]);
    });
  }
}

export async function withTransaction(db, task) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await task(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
