// Cloud blob presign, completion verification, download, and deletion routes.

import crypto from 'node:crypto';
import {
  deleteObject,
  objectKey,
  objectSize,
  signedDownloadUrl,
  signedUploadUrl,
} from '../oss.mjs';
import { body, send } from '../http.mjs';
import { withTransaction } from '../db.mjs';
import { createRateLimiter } from '../rate-limit.mjs';
import { pendingBlobCount, storageUsed } from '../billing/account.mjs';
import { member, ownerPlan, requireMember } from './projects.mjs';

const uuid = () => crypto.randomUUID();
const gigabytes = (bytes) => `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB`;

// Per-user sliding window for presign-upload so an account cannot flood OSS or the blobs table.
const presignLimiter = createRateLimiter({ windowMs: 60_000, maxKeys: 20_000 });
const PRESIGNS_PER_WINDOW = 180;
const MAX_PENDING_BLOBS_PER_OWNER = 500;

function limitPresign(userId, nowMs = Date.now()) {
  const check = presignLimiter.take(userId, PRESIGNS_PER_WINDOW, nowMs);
  if (!check.allowed) {
    throw Object.assign(new Error('文件上传请求过于频繁，请稍后再试。'), {
      status: 429,
      code: 'rate_limited',
      retryAfter: check.retryAfter,
    });
  }
}

async function projectBlob(db, projectId, blobId, userId) {
  const result = await db.query(
    'SELECT * FROM blobs WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL',
    [blobId, projectId],
  );
  if (!result.rows[0]) throw Object.assign(new Error('文件不存在。'), { status: 404 });
  await requireMember(db, projectId, userId, false);
  return result.rows[0];
}

/** Handles `/v1/projects/:id/blobs/presign-upload` and `/v1/blobs/:id/*`. */
export async function handleBlobs(request, response, { config, db }, path, user) {
  const presignMatch = path.match(/^\/v1\/projects\/([^/]+)\/blobs\/presign-upload$/);
  if (presignMatch && request.method === 'POST') {
    const projectId = presignMatch[1];
    await requireMember(db, projectId, user.sub, true);
    limitPresign(user.sub);
    const input = await body(request, 16_384);
    const sha256 = String(input.sha256 ?? '').toLowerCase();
    const size = Number(input.size);
    const contentType =
      String(input.contentType ?? 'application/octet-stream')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 160) || 'application/octet-stream';
    if (
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 200 * 1024 * 1024
    ) {
      throw Object.assign(new Error('文件摘要或大小无效。'), { status: 400 });
    }
    const key = objectKey(projectId, sha256);
    const { ownerId, plan } = await ownerPlan(db, projectId);
    // Serialize quota checks & blob upsert per owner so concurrent uploads can neither oversell
    // storage quota nor downgrade an already-completed blob back to `pending`.
    const outcome = await withTransaction(db, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('blob_quota:' || $1))", [ownerId]);
      const existing = await client.query(
        `SELECT id, object_key AS "objectKey", size_bytes AS "size", content_type AS "contentType"
           FROM blobs WHERE project_id = $1 AND sha256 = $2 AND status = 'complete' AND deleted_at IS NULL LIMIT 1`,
        [projectId, sha256],
      );
      if (existing.rows[0]) {
        return { existing: true, blob: existing.rows[0] };
      }
      const pending = await client.query(
        `SELECT size_bytes FROM blobs WHERE object_key = $1 AND status = 'pending' AND deleted_at IS NULL LIMIT 1`,
        [key],
      );
      const previousPendingSize = Number(pending.rows[0]?.size_bytes ?? 0);
      const used = await storageUsed(client, ownerId);
      if (used - previousPendingSize + size > plan.storageBytes)
        throw Object.assign(
          new Error(
            `云端空间不够了：项目所有者已用 ${gigabytes(used)}，套餐共 ${gigabytes(plan.storageBytes)}。请删掉不用的文件，或升级套餐。`,
          ),
          { status: 413, code: 'storage_full' },
        );
      if (
        !pending.rows[0] &&
        (await pendingBlobCount(client, ownerId)) >= MAX_PENDING_BLOBS_PER_OWNER
      )
        throw Object.assign(new Error('未完成的上传文件过多，请稍后再试。'), {
          status: 429,
          code: 'too_many_pending_uploads',
          retryAfter: 60,
        });
      // An interrupted or deleted upload of the same content keeps its row id; never revert a
      // live `complete` blob back to `pending`.
      const row = await client.query(
        `INSERT INTO blobs(id, project_id, object_key, sha256, size_bytes, content_type, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)
         ON CONFLICT (object_key) DO UPDATE SET size_bytes = EXCLUDED.size_bytes,
           content_type = EXCLUDED.content_type, status = 'pending', deleted_at = NULL, created_at = NOW()
         WHERE blobs.status <> 'complete' OR blobs.deleted_at IS NOT NULL
         RETURNING id`,
        [uuid(), projectId, key, sha256, size, contentType, user.sub],
      );
      if (!row.rows[0]) {
        const completed = await client.query(
          `SELECT id, object_key AS "objectKey", size_bytes AS "size", content_type AS "contentType"
             FROM blobs WHERE object_key = $1 AND status = 'complete' AND deleted_at IS NULL LIMIT 1`,
          [key],
        );
        if (completed.rows[0]) return { existing: true, blob: completed.rows[0] };
        throw Object.assign(new Error('文件状态已变化，请重试。'), { status: 409 });
      }
      return { existing: false, id: row.rows[0].id };
    });
    if (outcome.existing) {
      send(response, 200, {
        existing: true,
        blob: outcome.blob,
        downloadUrl: signedDownloadUrl(config, outcome.blob.objectKey),
      });
      return true;
    }
    send(response, 200, {
      existing: false,
      blob: { id: outcome.id, objectKey: key },
      uploadUrl: signedUploadUrl(config, key, contentType, Math.floor(Date.now() / 1000), size),
    });
    return true;
  }

  const blobMatch = path.match(/^\/v1\/blobs\/([^/]+)(?:\/(.*))?$/);
  if (!blobMatch) return false;
  const blobId = blobMatch[1];
  const suffix = blobMatch[2] ?? '';
  const found = await db.query('SELECT project_id FROM blobs WHERE id = $1', [blobId]);
  if (!found.rows[0]) throw Object.assign(new Error('文件不存在。'), { status: 404 });
  const blob = await projectBlob(db, found.rows[0].project_id, blobId, user.sub);
  if (request.method === 'POST' && suffix === 'complete') {
    await requireMember(db, found.rows[0].project_id, user.sub, true);
    if (blob.status !== 'pending') {
      send(response, 200, { ok: true });
      return true;
    }
    // Only content that is really stored, at the size that was signed for, counts as
    // uploaded; otherwise later uploads of the same file would skip it and find nothing.
    const stored = await objectSize(config, blob.object_key);
    if (stored === null)
      throw Object.assign(new Error('文件还没有传到云端，请重新同步。'), { status: 409 });
    if (stored !== Number(blob.size_bytes))
      throw Object.assign(new Error('传到云端的文件大小不对，请重新同步。'), { status: 409 });
    await db.query("UPDATE blobs SET status = 'complete' WHERE id = $1", [blobId]);
    send(response, 200, { ok: true, blob: { id: blob.id, objectKey: blob.object_key } });
    return true;
  }
  if (request.method === 'GET' && !suffix) {
    if (blob.status !== 'complete')
      throw Object.assign(new Error('文件尚未上传完成。'), { status: 409 });
    send(response, 200, { downloadUrl: signedDownloadUrl(config, blob.object_key) });
    return true;
  }
  if (request.method === 'DELETE' && !suffix) {
    const role = await member(db, found.rows[0].project_id, user.sub);
    if (role !== 'owner')
      throw Object.assign(new Error('只有项目所有者可以删除云端文件。'), { status: 403 });
    const used = await db.query(
      'SELECT 1 FROM sync_entities WHERE blob_id = $1 AND NOT deleted LIMIT 1',
      [blobId],
    );
    if (used.rows[0])
      throw Object.assign(new Error('文件仍在同步中使用，不能删除。'), { status: 409 });
    await deleteObject(config, blob.object_key);
    await db.query("UPDATE blobs SET status = 'deleted', deleted_at = NOW() WHERE id = $1", [
      blobId,
    ]);
    send(response, 200, { ok: true });
    return true;
  }
  return false;
}
