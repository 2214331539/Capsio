// Admin routes for upstream channels, model catalog, pricing, discovery, and probing.

import crypto from 'node:crypto';
import { body, fail, integer, send } from '../http.mjs';
import { withTransaction } from '../db.mjs';
import { createRateLimiter } from '../rate-limit.mjs';
import { withAutoPrices } from '../billing/pricing.mjs';
import {
  catalog,
  channelView,
  forgetModels,
  keyHint,
  openKey,
  sealKey,
} from '../billing/models.mjs';
import { typical } from '../billing/meter.mjs';
import { upstreamUrl } from '../billing/proxy.mjs';
import { assertSafeChannelTarget, validateChannelUrl } from '../billing/ssrf.mjs';
import { modelStats } from './queries.mjs';
import { nonNegative, required, text } from './helpers.mjs';

const MODEL_ID = /^[A-Za-z0-9._:/-]{1,80}$/;

/** A model ID from an upstream name, made unique among `taken`. */
export function uniqueModelId(source, taken) {
  const base =
    String(source)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._:/-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 72) || 'model';
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

// Names that are almost never chat models; the picker hides them unless asked.
const NOT_CHAT =
  /(embed|rerank|tts|whisper|dall-?e|image|audio|speech|asr|moderation|cosyvoice|paraformer|sambert|wanx|flux|diffusion|video|ocr|realtime)/i;

/** What a model service says it offers at {endpoint}/models, in any of the common shapes. */
export function readModelList(value) {
  const list = Array.isArray(value?.data)
    ? value.data
    : Array.isArray(value?.models)
      ? value.models
      : Array.isArray(value?.output?.models)
        ? value.output.models
        : null;
  if (!list) return null;
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const id = String(entry?.id ?? entry?.model ?? entry?.name ?? '').trim();
    if (!id || id.length > 120 || seen.has(id)) continue;
    seen.add(id);
    const modalities = entry?.architecture?.output_modalities ?? entry?.output_modalities;
    const textOut = Array.isArray(modalities)
      ? modalities.some((m) => String(m).toLowerCase() === 'text')
      : true;
    const name = String(entry?.display_name ?? entry?.displayName ?? entry?.name ?? id)
      .trim()
      .slice(0, 80);
    out.push({
      id,
      name: name === id ? id : name,
      ownedBy: String(entry?.owned_by ?? ''),
      chat: textOut && !NOT_CHAT.test(id),
    });
  }
  return out.sort((a, b) => Number(b.chat) - Number(a.chat) || a.id.localeCompare(b.id));
}

const channelProbes = createRateLimiter({ windowMs: 60_000, maxKeys: 1_000 });
const CHANNEL_PROBES_PER_WINDOW = 20;

function limitChannelProbes(adminId) {
  if (!channelProbes.take(adminId, CHANNEL_PROBES_PER_WINDOW).allowed) {
    throw fail(429, '渠道测试过于频繁，请稍后再试。', 'rate_limited');
  }
}

async function upstreamModels(config, channel) {
  const url = upstreamUrl(channel, 'responses');
  url.pathname = url.pathname.replace(/\/responses$/, '/models');
  const started = Date.now();
  try {
    const target = await assertSafeChannelTarget(url, config);
    const answer = await fetch(target, {
      headers: { authorization: `Bearer ${openKey(config, channel.key_cipher)}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (answer.status >= 300 && answer.status < 400) {
      await answer.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: null,
        latencyMs: Date.now() - started,
        models: null,
        error: '上游返回了重定向，已拒绝跟随',
      };
    }
    const value = await answer.json().catch(() => ({}));
    const models = answer.ok ? readModelList(value) : null;
    return {
      ok: answer.ok && !!models,
      status: answer.status,
      latencyMs: Date.now() - started,
      models,
      ...(answer.ok && !models ? { error: '服务没有返回模型列表' } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      latencyMs: Date.now() - started,
      models: null,
      error: error?.code === 'channel_blocked' ? error.message : '无法连接上游服务',
    };
  }
}

function readModel(input, existing = {}) {
  const read = (key, fallback) => (input[key] === undefined ? fallback : input[key]);
  // Prices follow the cost (plus 10%): all of them when the form asks, otherwise the ones left at 0.
  return withAutoPrices(
    {
      name: required(read('name', existing.name), 80, '对外名称'),
      tier: text(read('tier', existing.tier ?? '标准'), 20, '档位') || '标准',
      upstream: required(read('upstream', existing.upstream), 120, '上游模型'),
      channelId: required(read('channelId', existing.channelId), 80, '渠道'),
      backupChannelId:
        text(read('backupChannelId', existing.backupChannelId ?? ''), 80, '备用渠道') || null,
      costInput: nonNegative(read('costInput', existing.costInput ?? 0), '成本价'),
      costCached: nonNegative(read('costCached', existing.costCached ?? 0), '成本价'),
      costOutput: nonNegative(read('costOutput', existing.costOutput ?? 0), '成本价'),
      priceInput: Math.round(nonNegative(read('priceInput', existing.priceInput ?? 0), '售价')),
      priceCached: Math.round(nonNegative(read('priceCached', existing.priceCached ?? 0), '售价')),
      priceOutput: Math.round(nonNegative(read('priceOutput', existing.priceOutput ?? 0), '售价')),
      plans: (Array.isArray(read('plans', existing.plans)) ? read('plans', existing.plans) : [])
        .map(String)
        .filter((plan) => /^[a-z0-9_-]{1,40}$/.test(plan)),
      active: !!read('active', existing.active ?? false),
      isDefault: !!read('isDefault', existing.isDefault ?? false),
      sort: integer(read('sort', existing.sort ?? 0), 0, -1000, 1000),
    },
    input.autoPrice === true,
  );
}

/** Handles `/models*` and `/channels*` admin API endpoints. */
export async function handleModelAdmin(request, response, { config, db, admin, record }, path) {
  const method = request.method;
  if (method === 'GET' && path === '/models') {
    const [{ models, channels }, stats] = await Promise.all([catalog(db), modelStats(db)]);
    send(response, 200, {
      models: models.map((model) => ({
        ...model,
        margin: typical(model).margin,
        points30: stats.points[model.id] ?? 0,
      })),
      channels: [...channels.values()].map((row) => ({
        ...channelView(row),
        health: stats.channels[row.id] ?? null,
      })),
    });
    return true;
  }
  if (
    (method === 'POST' && path === '/models') ||
    (method === 'PUT' && path.startsWith('/models/'))
  ) {
    const input = await body(request, 8192);
    const { models, channels } = await catalog(db);
    const existingId = method === 'PUT' ? decodeURIComponent(path.slice('/models/'.length)) : null;
    const existing = existingId ? models.find((model) => model.id === existingId) : null;
    if (existingId && !existing) throw fail(404, '模型不存在。');
    const id = existing ? existing.id : required(input.id, 80, '模型 ID');
    if (!MODEL_ID.test(id)) throw fail(400, '模型 ID 只能用字母、数字和 . _ : / -。');
    if (!existing && models.some((model) => model.id === id)) throw fail(409, '模型 ID 已存在。');
    const next = readModel(input, existing ?? {});
    if (!channels.has(next.channelId)) throw fail(400, '渠道不存在。');
    if (next.backupChannelId && !channels.has(next.backupChannelId))
      throw fail(400, '备用渠道不存在。');
    if (next.active && !(next.priceInput || next.priceOutput))
      throw fail(400, '上架前请先填写成本价，售价会按成本加 10% 算出。');
    await withTransaction(db, async (client) => {
      if (next.isDefault)
        await client.query('UPDATE models SET is_default = FALSE WHERE id <> $1', [id]);
      await client.query(
        `INSERT INTO models(id, name, tier, upstream, channel_id, backup_channel_id, cost_input, cost_cached, cost_output,
                            price_input, price_cached, price_output, plans, active, is_default, sort, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW())
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, tier = EXCLUDED.tier, upstream = EXCLUDED.upstream,
           channel_id = EXCLUDED.channel_id, backup_channel_id = EXCLUDED.backup_channel_id,
           cost_input = EXCLUDED.cost_input, cost_cached = EXCLUDED.cost_cached, cost_output = EXCLUDED.cost_output,
           price_input = EXCLUDED.price_input, price_cached = EXCLUDED.price_cached, price_output = EXCLUDED.price_output,
           plans = EXCLUDED.plans, active = EXCLUDED.active, is_default = EXCLUDED.is_default, sort = EXCLUDED.sort,
           updated_at = NOW()`,
        [
          id,
          next.name,
          next.tier,
          next.upstream,
          next.channelId,
          next.backupChannelId,
          next.costInput,
          next.costCached,
          next.costOutput,
          next.priceInput,
          next.priceCached,
          next.priceOutput,
          next.plans,
          next.active,
          next.isDefault,
          next.sort,
        ],
      );
    });
    forgetModels();
    await record({
      action: existing ? '修改模型' : '新增模型',
      targetType: 'model',
      targetId: id,
      target: next.name,
      before: existing ?? undefined,
      after: next,
    });
    send(response, 200, { ok: true });
    return true;
  }
  if (method === 'POST' && path === '/models/import') {
    const input = await body(request, 65_536);
    const { models, channels } = await catalog(db);
    const channel = channels.get(String(input.channelId ?? ''));
    if (!channel) throw fail(400, '渠道不存在。');
    const wanted = (Array.isArray(input.models) ? input.models : []).slice(0, 200);
    if (!wanted.length) throw fail(400, '请选择要添加的模型。');
    const taken = new Set(models.map((m) => m.id));
    const sort = models.reduce((max, m) => Math.max(max, m.sort), 0);
    const created = [];
    await withTransaction(db, async (client) => {
      for (const [index, item] of wanted.entries()) {
        const upstream = required(item?.upstream, 120, '上游模型');
        const id = uniqueModelId(text(item?.id, 80, '模型 ID') || upstream, taken);
        const name = text(item?.name, 80, '对外名称') || upstream;
        taken.add(id);
        // Added unlisted and without prices: they are listed after pricing.
        await client.query(
          `INSERT INTO models(id, name, tier, upstream, channel_id, plans, active, is_default, sort, updated_at)
           VALUES ($1, $2, '标准', $3, $4, '{pro}', FALSE, FALSE, $5, NOW())`,
          [id, name, upstream, channel.id, sort + index + 1],
        );
        created.push({ id, name, upstream });
      }
    });
    forgetModels();
    await record({
      action: '导入模型',
      targetType: 'channel',
      targetId: channel.id,
      target: channel.name,
      after: { models: created },
    });
    send(response, 201, { models: created });
    return true;
  }
  if (
    (method === 'POST' && path === '/channels') ||
    (method === 'PUT' && /^\/channels\/[^/]+$/.test(path))
  ) {
    const input = await body(request, 8192);
    const existingId =
      method === 'PUT' ? decodeURIComponent(path.slice('/channels/'.length)) : null;
    const { channels } = await catalog(db);
    const existing = existingId ? channels.get(existingId) : null;
    if (existingId && !existing) throw fail(404, '渠道不存在。');
    const name = required(input.name ?? existing?.name, 60, '名称');
    const endpoint = required(input.endpoint ?? existing?.endpoint, 500, '地址');
    const chatEndpoint =
      text(input.chatEndpoint ?? existing?.chat_endpoint ?? '', 500, '地址') || null;
    for (const value of [endpoint, chatEndpoint].filter(Boolean)) {
      if (config.production) await assertSafeChannelTarget(value, config);
      else validateChannelUrl(value, config);
    }
    const key = text(input.key, 4096, '密钥');
    if (!existing && !key) throw fail(400, '请填写密钥。');
    // A stored key is only ever sent to the hosts it was entered for: pointing a channel at
    // another host takes the key again, or a test call would hand it to that host.
    if (existing && !key) {
      const known = new Set(
        [existing.endpoint, existing.chat_endpoint].filter(Boolean).map((v) => new URL(v).host),
      );
      if ([endpoint, chatEndpoint].filter(Boolean).some((v) => !known.has(new URL(v).host)))
        throw fail(400, '渠道地址换了服务商，请重新填写密钥。');
    }
    const active = input.active === undefined ? (existing?.active ?? true) : !!input.active;
    const id = existing?.id ?? crypto.randomUUID();
    await db.query(
      `INSERT INTO channels(id, name, endpoint, chat_endpoint, key_cipher, key_hint, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, endpoint = EXCLUDED.endpoint, chat_endpoint = EXCLUDED.chat_endpoint,
         key_cipher = EXCLUDED.key_cipher, key_hint = EXCLUDED.key_hint, active = EXCLUDED.active, updated_at = NOW()`,
      [
        id,
        name,
        endpoint,
        chatEndpoint,
        key ? sealKey(config, key) : existing.key_cipher,
        key ? keyHint(key) : existing.key_hint,
        active,
      ],
    );
    forgetModels();
    await record({
      action: existing ? '修改渠道' : '新增渠道',
      targetType: 'channel',
      targetId: id,
      target: name,
      before: existing ? channelView(existing) : undefined,
      after: {
        name,
        endpoint,
        chatEndpoint,
        active,
        keyHint: key ? keyHint(key) : existing.key_hint,
        keyChanged: !!key,
      },
    });
    send(response, 200, { ok: true, id });
    return true;
  }
  const channelMatch = path.match(/^\/channels\/([^/]+)\/(test|models)$/);
  if (
    channelMatch &&
    ((method === 'POST' && channelMatch[2] === 'test') ||
      (method === 'GET' && channelMatch[2] === 'models'))
  ) {
    limitChannelProbes(admin.id);
    const { models, channels } = await catalog(db);
    const channel = channels.get(decodeURIComponent(channelMatch[1]));
    if (!channel) throw fail(404, '渠道不存在。');
    const found = await upstreamModels(config, channel);
    if (channelMatch[2] === 'test') {
      send(response, 200, { ...found, models: found.models ? found.models.length : null });
      return true;
    }
    if (!found.ok)
      throw fail(
        502,
        `读取上游模型列表失败：${found.status ? `HTTP ${found.status}` : found.error}`,
      );
    // Mark the ones already added from this channel, by their upstream name.
    const added = new Map(
      models.filter((m) => m.channelId === channel.id).map((m) => [m.upstream, m.id]),
    );
    send(response, 200, {
      models: found.models.map((m) => ({ ...m, added: added.get(m.id) ?? null })),
    });
    return true;
  }
  return false;
}
