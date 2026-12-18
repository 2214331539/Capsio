// Background work in the service process: expiring old grants/sessions and
// reaping abandoned pending uploads from OSS and the database.

import { expireGrants } from './billing/ledger.mjs';
import { deleteObject } from './oss.mjs';
import { runAutoBugMaintenance } from './autobug/store.mjs';

/** Uncompleted uploads older than this (well past the max 1 h presign TTL) are reaped. */
export const PENDING_BLOB_TTL_MS = 6 * 3600_000;
const REAP_BATCH_LIMIT = 200;

function hasOssConfig(config) {
  return Boolean(
    config?.oss?.endpoint &&
    config?.oss?.bucket &&
    config?.oss?.accessKeyId &&
    config?.oss?.accessKeySecret,
  );
}

/** Deletes abandoned pending blobs older than `ttlMs` from OSS and marks them deleted. */
export async function reapPendingBlobs(db, config, now = new Date(), ttlMs = PENDING_BLOB_TTL_MS) {
  const cutoff = new Date(now.getTime() - ttlMs);
  const stale = await db.query(
    `SELECT b.id, b.object_key
       FROM blobs b
      WHERE b.status = 'pending'
        AND b.deleted_at IS NULL
        AND b.created_at <= $1
        AND NOT EXISTS (
          SELECT 1 FROM sync_entities e WHERE e.blob_id = b.id AND NOT e.deleted
        )
      ORDER BY b.created_at
      LIMIT $2`,
    [cutoff, REAP_BATCH_LIMIT],
  );
  const removeFromOss = hasOssConfig(config);
  let reaped = 0;
  for (const row of stale.rows) {
    if (removeFromOss) {
      try {
        await deleteObject(config, row.object_key);
      } catch (error) {
        console.error('jobs reapPendingBlobs oss delete', row.object_key, error);
        continue;
      }
    }
    const updated = await db.query(
      "UPDATE blobs SET status = 'deleted', deleted_at = $2 WHERE id = $1 AND status = 'pending'",
      [row.id, now],
    );
    reaped += updated.rowCount ?? 0;
  }
  return reaped;
}

/** Purge expired auth credentials and old telemetry events so tables do not grow unbounded. */
export async function purgeExpiredRecords(db, now = new Date()) {
  const bugCutoff = new Date(now.getTime() - 90 * 24 * 3600_000);
  await db.query('DELETE FROM admin_sessions WHERE expires_at <= $1', [now]);
  await db.query('DELETE FROM refresh_tokens WHERE expires_at <= $1', [now]);
  await db.query('DELETE FROM auth_codes WHERE expires_at <= $1', [now]);
  await db
    .query('DELETE FROM bug_events WHERE created_at <= $1', [bugCutoff])
    .catch((error) => console.error('jobs purge bug_events', error?.message ?? error));
}

export async function runJobs(db, configOrNow = new Date(), maybeNow) {
  const config = configOrNow instanceof Date ? null : configOrNow;
  const now = configOrNow instanceof Date ? configOrNow : (maybeNow ?? new Date());
  await expireGrants(db, now);
  await purgeExpiredRecords(db, now);
  await reapPendingBlobs(db, config, now);
  try {
    await runAutoBugMaintenance(db, now);
  } catch (error) {
    console.error('jobs autobug', error?.message ?? error);
  }
}

/** Runs the jobs at start and then every hour; returns a function that stops them. */
export function startJobs(db, config = null) {
  const run = () => runJobs(db, config).catch((error) => console.error('jobs', error));
  const first = setTimeout(run, 5_000);
  const timer = setInterval(run, 3600_000);
  timer.unref?.();
  first.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
