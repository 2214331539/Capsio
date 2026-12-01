// Admin routes for users, teams, plans, redeem codes, orders, and account lookups.

import crypto from 'node:crypto';
import { body, fail, integer, send } from '../http.mjs';
import { withTransaction } from '../db.mjs';
import { normalizePhone } from '../sms.mjs';
import { forgetStatus } from '../auth.mjs';
import { addGrant, balance, debit, ensureGrants, resetPeriodGrant } from '../billing/ledger.mjs';
import { addDays, plans as allPlans } from '../billing/plans.mjs';
import {
  addOrder,
  codeHash,
  extendPlan,
  newCode,
  resetToday,
  usedToday,
} from '../billing/account.mjs';
import { resetLimits } from '../billing/limits.mjs';
import { maskPhone, teamDetail, teams, userDetail, users } from './queries.mjs';
import { nonNegative, required, text, userLabel } from './helpers.mjs';

/** Handles `/users*`, `/teams*`, `/plans*`, `/codes*`, `/orders`, and `/lookup` admin endpoints. */
export async function handleUserAdmin(request, response, { db, admin, record }, path, url) {
  const method = request.method;
  if (method === 'GET' && path === '/users') {
    send(response, 200, await users(db, Object.fromEntries(url.searchParams)));
    return true;
  }
  if (method === 'GET' && path === '/teams') {
    send(response, 200, { teams: await teams(db) });
    return true;
  }
  if (method === 'GET' && path === '/plans') {
    send(response, 200, { plans: await allPlans(db) });
    return true;
  }

  const teamMatch = path.match(/^\/teams\/([^/]+)$/);
  if (method === 'GET' && teamMatch) {
    const detail = await teamDetail(db, decodeURIComponent(teamMatch[1]));
    if (!detail) throw fail(404, '团队不存在。');
    send(response, 200, detail);
    return true;
  }

  const userMatch = path.match(/^\/users\/([^/]+)(?:\/(.+))?$/);
  if (userMatch) {
    const userId = decodeURIComponent(userMatch[1]);
    const action = userMatch[2] ?? '';
    if (method === 'GET' && !action) {
      const detail = await userDetail(db, userId);
      if (!detail) throw fail(404, '用户不存在。');
      send(response, 200, detail);
      return true;
    }
    const label = await userLabel(db, userId);
    const target = { targetType: 'user', targetId: userId, target: label };
    if (method === 'POST' && action === 'reveal') {
      const result = await db.query('SELECT phone FROM users WHERE id = $1', [userId]);
      const input = await body(request, 4096);
      await record({
        ...target,
        action: '显示手机号',
        reason: text(input.reason, 200, '原因') || null,
      });
      send(response, 200, { phone: result.rows[0].phone });
      return true;
    }
    if (method === 'POST' && action === 'credits') {
      const input = await body(request, 4096);
      const delta = integer(input.delta, null, -1_000_000, 1_000_000);
      if (!delta) throw fail(400, '请输入要调整的点数。');
      const reason = required(input.reason, 200, '原因');
      const note = text(input.note, 500, '备注');
      const days = integer(input.days, 90, 1, 3650);
      const now = new Date();
      await withTransaction(db, async (client) => {
        await ensureGrants(client, userId, now);
        if (delta > 0)
          await addGrant(client, userId, {
            source: 'adjust',
            points: delta,
            startsAt: now,
            expiresAt: addDays(now, days),
            note: [reason, note].filter(Boolean).join('：'),
            adminId: admin.id,
            now,
          });
        else
          await debit(
            client,
            userId,
            -delta,
            {
              reason: 'adjust',
              adminId: admin.id,
              note: [reason, note].filter(Boolean).join('：'),
              allowDebt: false,
            },
            now,
          );
      });
      await record({
        ...target,
        action: delta > 0 ? '增加额度' : '扣减额度',
        after: { points: delta, days: delta > 0 ? days : null },
        reason: [reason, note].filter(Boolean).join('：'),
      });
      send(response, 200, { ok: true });
      return true;
    }
    if (method === 'POST' && action === 'refresh-period') {
      // Grants are added when the user next asks; this adds a missing one now.
      const before = await balance(db, userId);
      await withTransaction(db, (client) => ensureGrants(client, userId, new Date()));
      const added = (await balance(db, userId)) - before;
      await record({ ...target, action: '刷新本周期额度', after: { points: added } });
      send(response, 200, { added });
      return true;
    }
    if (method === 'POST' && action === 'reset-period') {
      const input = await body(request, 4096);
      const reason = required(input.reason, 200, '原因');
      const added = await withTransaction(db, (client) =>
        resetPeriodGrant(client, userId, { adminId: admin.id, note: `重置本周期额度：${reason}` }),
      );
      if (added === null) throw fail(400, '当前套餐没有按周期发放的点数。');
      await record({ ...target, action: '重置本周期额度', after: { points: added }, reason });
      send(response, 200, { added });
      return true;
    }
    if (method === 'POST' && action === 'reset-today') {
      const input = await body(request, 4096);
      const reason = required(input.reason, 200, '原因');
      const before = await usedToday(db, userId);
      await resetToday(db, userId, admin.id);
      await record({ ...target, action: '重置今日用量', before: { points: before }, reason });
      send(response, 200, { before });
      return true;
    }
    if (method === 'POST' && action === 'plan') {
      const input = await body(request, 4096);
      const planId = required(input.planId, 40, '套餐');
      const months = planId === 'free' ? 0 : integer(input.months, null, 1, 60);
      if (planId !== 'free' && !months) throw fail(400, '请选择时长。');
      const method_ = required(input.method, 20, '收款方式');
      const amount = Math.round(nonNegative(input.amount ?? 0, '金额') * 100);
      const note = text(input.note, 500, '备注');
      const plan = (await allPlans(db)).find((item) => item.id === planId);
      if (!plan) throw fail(400, '套餐不存在。');
      const endsAt = await withTransaction(db, async (client) => {
        const orderId =
          planId === 'free'
            ? null
            : await addOrder(client, {
                userId,
                item: `${plan.name} · ${months} 个月`,
                planId,
                months,
                amount,
                method: method_,
                note,
                adminId: admin.id,
              });
        return extendPlan(client, userId, planId, months, 'manual', { orderId, adminId: admin.id });
      });
      await record({
        ...target,
        action: planId === 'free' ? '改为免费版' : '开通套餐',
        after: { plan: plan.name, months, method: method_, amount: amount / 100, endsAt },
        reason: note || null,
      });
      send(response, 200, { ok: true, endsAt });
      return true;
    }
    if (method === 'POST' && action === 'limits') {
      const input = await body(request, 4096);
      const before =
        (
          await db.query(
            'SELECT rpm, concurrency, daily_points, until FROM user_limits WHERE user_id = $1',
            [userId],
          )
        ).rows[0] ?? null;
      if (input.clear) {
        await db.query('DELETE FROM user_limits WHERE user_id = $1', [userId]);
        resetLimits(userId);
        await record({ ...target, action: '恢复套餐限制', before });
        send(response, 200, { ok: true });
        return true;
      }
      const rpm = integer(input.rpm, null, 1, 10_000);
      const concurrency = integer(input.concurrency, null, 1, 100);
      const daily = integer(input.dailyPoints, null, 0, 100_000_000);
      const days = integer(input.days, null, 1, 3650);
      const reason = required(input.reason, 200, '原因');
      const until = days ? addDays(new Date(), days) : null;
      await db.query(
        `INSERT INTO user_limits(user_id, rpm, concurrency, daily_points, until, reason, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (user_id) DO UPDATE SET rpm = EXCLUDED.rpm, concurrency = EXCLUDED.concurrency,
           daily_points = EXCLUDED.daily_points, until = EXCLUDED.until, reason = EXCLUDED.reason,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [userId, rpm, concurrency, daily, until, reason, admin.id],
      );
      resetLimits(userId);
      await record({
        ...target,
        action: '单独限制',
        before,
        after: { rpm, concurrency, dailyPoints: daily, until },
        reason,
      });
      send(response, 200, { ok: true });
      return true;
    }
    if (method === 'POST' && action === 'status') {
      const input = await body(request, 4096);
      const disabled = !!input.disabled;
      const reason = disabled
        ? required(input.reason, 200, '原因')
        : text(input.reason, 200, '原因');
      if (userId === admin.id && disabled) throw fail(400, '不能停用自己的账号。');
      await withTransaction(db, async (client) => {
        await client.query(
          'UPDATE users SET status = $2, disabled_reason = $3, updated_at = NOW() WHERE id = $1',
          [userId, disabled ? 'disabled' : 'active', disabled ? reason : null],
        );
        if (disabled) {
          await client.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
          await client.query(
            'UPDATE model_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
            [userId],
          );
          await client.query('DELETE FROM admin_sessions WHERE user_id = $1', [userId]);
        }
      });
      forgetStatus(userId);
      await record({
        ...target,
        action: disabled ? '停用账号' : '恢复账号',
        reason: reason || null,
      });
      send(response, 200, { ok: true });
      return true;
    }
    if (method === 'POST' && action === 'sign-out') {
      const tokens = await db.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
      const models = await db.query(
        'UPDATE model_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId],
      );
      await record({
        ...target,
        action: '强制下线',
        after: { sessions: tokens.rowCount, modelTokens: models.rowCount },
      });
      send(response, 200, { ok: true, sessions: tokens.rowCount, modelTokens: models.rowCount });
      return true;
    }
    const deviceMatch = action.match(/^devices\/([^/]+)$/);
    if (method === 'DELETE' && deviceMatch) {
      const id = decodeURIComponent(deviceMatch[1]);
      // A device can hold a few valid tokens at once; all of them end.
      const result = await db.query(
        `UPDATE model_tokens SET revoked_at = NOW()
          WHERE user_id = $2 AND revoked_at IS NULL
            AND device_id = (SELECT device_id FROM model_tokens WHERE id = $1 AND user_id = $2)
        RETURNING device_name`,
        [id, userId],
      );
      if (result.rows[0])
        await record({
          ...target,
          action: '吊销模型令牌',
          after: { device: result.rows[0].device_name },
        });
      send(response, 200, { ok: true });
      return true;
    }
    throw fail(404, '未知操作。');
  }

  const planMatch = path.match(/^\/plans\/([^/]+)$/);
  if (method === 'PUT' && planMatch) {
    const planId = decodeURIComponent(planMatch[1]);
    const before = (await allPlans(db)).find((plan) => plan.id === planId);
    if (!before) throw fail(404, '套餐不存在。');
    const input = await body(request, 8192);
    const next = {
      name: required(input.name ?? before.name, 40, '名称'),
      priceMonth: integer(input.priceMonth, before.priceMonth, 0, 100_000_000),
      priceYear: integer(input.priceYear, before.priceYear, 0, 100_000_000),
      monthlyPoints: integer(input.monthlyPoints, before.monthlyPoints, 0, 100_000_000),
      dailyPoints: integer(input.dailyPoints, before.dailyPoints, 0, 100_000_000),
      storageBytes: integer(input.storageBytes, before.storageBytes, 0, 1e15),
      maxMembers:
        input.maxMembers === null ? null : integer(input.maxMembers, before.maxMembers, 1, 100_000),
      historyDays: integer(input.historyDays, before.historyDays, 1, 36500),
      rpm: integer(input.rpm, before.rpm, 1, 10_000),
      concurrency: integer(input.concurrency, before.concurrency, 1, 100),
      maxOutputTokens: integer(input.maxOutputTokens, before.maxOutputTokens, 256, 1_000_000),
      active: input.active === undefined ? before.active : !!input.active,
    };
    if (planId === 'free' && !next.active) throw fail(400, '免费版不能下架。');
    await db.query(
      `UPDATE plans SET name = $2, price_month = $3, price_year = $4, monthly_points = $5, daily_points = $6,
              storage_bytes = $7, max_members = $8, history_days = $9, rpm = $10, concurrency = $11,
              max_output_tokens = $12, active = $13, updated_at = NOW() WHERE id = $1`,
      [
        planId,
        next.name,
        next.priceMonth,
        next.priceYear,
        next.monthlyPoints,
        next.dailyPoints,
        next.storageBytes,
        next.maxMembers,
        next.historyDays,
        next.rpm,
        next.concurrency,
        next.maxOutputTokens,
        next.active,
      ],
    );
    await record({
      action: '修改套餐',
      targetType: 'plan',
      targetId: planId,
      target: next.name,
      before,
      after: next,
    });
    send(response, 200, { ok: true });
    return true;
  }

  if (method === 'GET' && path === '/codes') {
    const result = await db.query(
      `SELECT b.*, p.name AS plan_name, COUNT(c.used_by) AS used, u.phone AS creator
         FROM redeem_batches b LEFT JOIN redeem_codes c ON c.batch_id = b.id
         LEFT JOIN plans p ON p.id = b.plan_id LEFT JOIN users u ON u.id = b.created_by
        GROUP BY b.id, p.name, u.phone ORDER BY b.created_at DESC`,
    );
    send(response, 200, {
      batches: result.rows.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        face:
          row.kind === 'plan'
            ? `${row.plan_name} · ${row.months} 个月`
            : `${Number(row.points).toLocaleString('en-US')} 点 · ${row.valid_days} 天`,
        count: Number(row.count),
        used: Number(row.used),
        redeemUntil: row.redeem_until,
        createdAt: row.created_at,
        creator: maskPhone(row.creator),
        voided: !!row.voided_at,
      })),
    });
    return true;
  }
  if (method === 'POST' && path === '/codes') {
    const input = await body(request, 4096);
    const name = required(input.name, 60, '批次名称');
    const kind = input.kind === 'points' ? 'points' : 'plan';
    const count = integer(input.count, null, 1, 1000);
    if (!count) throw fail(400, '请填写数量。');
    const until = new Date(String(input.redeemUntil ?? ''));
    if (Number.isNaN(until.getTime()) || until <= new Date()) throw fail(400, '兑换截止日期无效。');
    let planId = null;
    let months = null;
    let points = null;
    let validDays = null;
    if (kind === 'plan') {
      planId = required(input.planId, 40, '套餐');
      if (!(await allPlans(db)).some((plan) => plan.id === planId && plan.id !== 'free'))
        throw fail(400, '套餐不存在。');
      months = integer(input.months, null, 1, 36);
      if (!months) throw fail(400, '请选择时长。');
    } else {
      points = integer(input.points, null, 1, 10_000_000);
      validDays = integer(input.validDays, 90, 1, 3650);
      if (!points) throw fail(400, '请填写点数。');
    }
    const id = crypto.randomUUID();
    const codes = Array.from({ length: count }, newCode);
    await withTransaction(db, async (client) => {
      await client.query(
        `INSERT INTO redeem_batches(id, name, kind, plan_id, months, points, valid_days, count, redeem_until, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, name, kind, planId, months, points, validDays, count, until, admin.id],
      );
      for (const code of codes)
        await client.query('INSERT INTO redeem_codes(code_hash, batch_id) VALUES ($1, $2)', [
          codeHash(code),
          id,
        ]);
    });
    await record({
      action: '生成兑换码',
      targetType: 'codes',
      targetId: id,
      target: name,
      after: { kind, planId, months, points, validDays, count, redeemUntil: until },
    });
    // The codes are shown this once; only their hashes are kept.
    send(response, 201, { id, codes });
    return true;
  }
  const voidMatch = path.match(/^\/codes\/([^/]+)\/void$/);
  if (method === 'POST' && voidMatch) {
    const id = decodeURIComponent(voidMatch[1]);
    const result = await db.query(
      'UPDATE redeem_batches SET voided_at = NOW() WHERE id = $1 AND voided_at IS NULL RETURNING name',
      [id],
    );
    if (result.rows[0])
      await record({
        action: '作废兑换码',
        targetType: 'codes',
        targetId: id,
        target: result.rows[0].name,
      });
    send(response, 200, { ok: true });
    return true;
  }

  if (method === 'GET' && path === '/orders') {
    const result = await db.query(
      `SELECT o.*, u.phone, u.nickname, a.phone AS admin_phone FROM orders o JOIN users u ON u.id = o.user_id
         LEFT JOIN users a ON a.id = o.created_by ORDER BY o.created_at DESC LIMIT 200`,
    );
    send(response, 200, {
      orders: result.rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        user: row.nickname || maskPhone(row.phone),
        phone: maskPhone(row.phone),
        item: row.item,
        amount: Number(row.amount) / 100,
        method: row.method,
        status: row.status,
        note: row.note ?? '',
        invoice: row.invoice,
        createdAt: row.created_at,
        admin: maskPhone(row.admin_phone),
      })),
    });
    return true;
  }
  if (method === 'GET' && path === '/lookup') {
    const phone = normalizePhone(url.searchParams.get('phone'));
    const result = await db.query('SELECT id, phone, nickname FROM users WHERE phone = $1', [
      phone,
    ]);
    const row = result.rows[0];
    if (!row) throw fail(404, '这个手机号还没有注册。');
    send(response, 200, {
      id: row.id,
      name: row.nickname || maskPhone(row.phone),
      phone: maskPhone(row.phone),
    });
    return true;
  }
  return false;
}
