// Shared validation, audit-logging, and lookup helpers for admin API routes.

import { clientAddress, fail } from '../http.mjs';
import { maskPhone } from './queries.mjs';

export async function audit(db, admin, request, config, entry) {
  await db.query(
    `INSERT INTO admin_audit(admin_id, admin_phone, action, target_type, target_id, target_label, before, after, reason, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      admin.id,
      admin.phone,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      entry.target ?? null,
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
      entry.reason ?? null,
      clientAddress(request, config),
    ],
  );
}

export const text = (value, max, name) => {
  const out = String(value ?? '').trim();
  if (out.length > max) throw fail(400, `${name}过长。`);
  return out;
};

export const required = (value, max, name) => {
  const out = text(value, max, name);
  if (!out) throw fail(400, `请填写${name}。`);
  return out;
};

export function nonNegative(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1e9) throw fail(400, `${name}无效。`);
  return parsed;
}

export async function userLabel(db, userId) {
  const result = await db.query('SELECT phone, nickname FROM users WHERE id = $1', [userId]);
  const row = result.rows[0];
  if (!row) throw fail(404, '用户不存在。');
  return `${row.nickname || ''}${row.nickname ? ' ' : ''}${maskPhone(row.phone)}`;
}
