// The official model gateway: checks the plan, points and limits, relays the
// request to the model's channel, counts the tokens on the way back and takes
// the points. Nothing of what is asked or answered is stored.

import crypto from 'node:crypto';
import { once } from 'node:events';
import { body, fail } from '../http.mjs';
import { withTransaction } from '../db.mjs';
import { balance, ensureGrants } from './ledger.mjs';
import { currentPlan } from './plans.mjs';
import { catalog, availableTo, openKey } from './models.mjs';
import { acquire, effectiveLimits } from './limits.mjs';
import { charge, createMeter, promptChars } from './meter.mjs';
import { recordUsage, usedToday } from './account.mjs';
import { assertSafeChannelTarget, isAllowedUpstreamContentType } from './ssrf.mjs';

const KINDS = {
  '/v1/responses': 'responses',
  '/v1/models/responses': 'responses',
  '/v1/chat/completions': 'chat/completions',
  '/v1/translate/chat/completions': 'chat/completions',
};

// Full-text translation sends one short request per paragraph, several at a time, in the
// background. It gets its own allowance so it neither waits behind the plan's limit of a few
// requests at once nor takes those slots from the user's conversations. Points and the daily
// limit apply as usual.
export const TRANSLATION_LIMITS = { rpm: 600, concurrency: 8 };
const TRANSLATION_MAX_OUTPUT_TOKENS = 8192;
// Work the app does by itself (recommendations; it says so with x-capsio-background: 1) gets
// an allowance of its own too, so it never takes a slot from a conversation.
export const BACKGROUND_LIMITS = { rpm: 30, concurrency: 2 };

/**
 * Prevents the high-throughput `/v1/translate/chat/completions` lane (600 RPM / 8 concurrency)
 * from being abused to bypass normal chat/agent plan rate limits (e.g. multi-turn conversations,
 * tool-calling loops, or multimodal image analysis).
 */
export function assertTranslationRequest(input) {
  if (
    (Array.isArray(input.tools) && input.tools.length > 0) ||
    input.tool_choice ||
    (Array.isArray(input.functions) && input.functions.length > 0) ||
    input.function_call
  ) {
    throw fail(400, '翻译通道不支持工具调用请求。', 'translation_only_endpoint');
  }
  const turns = Array.isArray(input.messages)
    ? input.messages
    : Array.isArray(input.input)
      ? input.input
      : [];
  if (turns.length > 3) {
    throw fail(400, '翻译通道仅用于单轮翻译请求。', 'translation_only_endpoint');
  }
  for (const turn of turns) {
    const role = String(turn?.role ?? '').toLowerCase();
    if (role === 'assistant' || role === 'tool' || role === 'function') {
      throw fail(400, '翻译通道仅用于单轮翻译请求。', 'translation_only_endpoint');
    }
    if (Array.isArray(turn?.content)) {
      const hasMedia = turn.content.some((part) => {
        const type = String(part?.type ?? '').toLowerCase();
        return (
          type === 'image_url' ||
          type === 'input_image' ||
          type === 'input_audio' ||
          Boolean(part?.image_url)
        );
      });
      if (hasMedia) {
        throw fail(400, '翻译通道不支持图片或音频输入。', 'translation_only_endpoint');
      }
    }
  }
}

export const isModelPath = (path) => path in KINDS;

export function upstreamUrl(channel, kind) {
  const endpoint =
    kind === 'chat/completions' ? channel.chat_endpoint || channel.endpoint : channel.endpoint;
  const url = new URL(endpoint);
  const base = url.pathname
    .replace(/\/(?:responses|chat\/completions)\/?$/, '')
    .replace(/\/+$/, '');
  url.pathname = `${base}/${kind}`;
  return url;
}

/** Keeps a requested output length within the plan's cap; never adds one that was not asked for. */
function capOutput(input, kind, cap) {
  const next = { ...input };
  const keys =
    kind === 'responses' ? ['max_output_tokens'] : ['max_tokens', 'max_completion_tokens'];
  for (const key of keys) if (Number(next[key]) > cap) next[key] = cap;
  return next;
}

export async function proxyModel(request, response, { config, db }, path, who) {
  const kind = KINDS[path];
  const input = await body(request, config.officialModel?.maxBodyBytes ?? 4_194_304);
  const { models, channels } = await catalog(db);
  const wanted = String(input.model ?? '').trim();
  const model = wanted
    ? models.find((item) => item.id === wanted && item.active)
    : (models.find((item) => item.isDefault && item.active) ?? models.find((item) => item.active));
  if (!model)
    throw fail(
      404,
      wanted ? `官方模型“${wanted}”不存在或已下架。` : '还没有可用的官方模型。',
      'model_not_found',
    );
  const now = new Date();
  const userId = who.sub;
  const { plan } = await currentPlan(db, userId, now);
  if (!model.plans.includes(plan.id))
    throw fail(403, `${model.name} 只对${availableTo(model)}开放。`, 'model_not_in_plan');
  const limits = await effectiveLimits(db, userId, plan, now);
  // A refusal is kept in the usage log (not the daily totals), so the admin pages show who
  // hit which limit and when: `limited` (too fast), `daily_limit` or `quota_exhausted`.
  const refused = async (error) => {
    const status = error.code === 'rate_limited' ? 'limited' : error.code;
    await db
      .query(
        `INSERT INTO usage_events(id, user_id, model_id, status, http_status, latency_ms)
         VALUES ($1, $2, $3, $4, $5, 0)`,
        [crypto.randomUUID(), userId, model.id, status, error.status],
      )
      .catch((failure) => console.error('usage', failure));
    return error;
  };
  const available = await withTransaction(db, async (client) => {
    await ensureGrants(client, userId, now);
    return balance(client, userId, now);
  });
  if (available <= 0) throw await refused(fail(402, '官方模型额度已用完。', 'quota_exhausted'));
  if ((await usedToday(db, userId, now)) >= limits.dailyPoints)
    throw await refused(
      fail(429, `今天的用量已到单日上限 ${limits.dailyPoints} 点，明天 0 点恢复。`, 'daily_limit'),
    );
  const translating = path.startsWith('/v1/translate/');
  if (translating) assertTranslationRequest(input);
  const background = request.headers['x-capsio-background'] === '1';
  let release;
  try {
    release = translating
      ? acquire(`${userId}:translate`, TRANSLATION_LIMITS)
      : background
        ? acquire(`${userId}:background`, BACKGROUND_LIMITS)
        : acquire(userId, limits);
  } catch (error) {
    throw error?.code === 'rate_limited' ? await refused(error) : error;
  }
  try {
    await relay({
      request,
      response,
      config,
      db,
      kind,
      input,
      model,
      channels,
      plan,
      userId,
      translating,
    });
  } finally {
    release();
  }
}

async function relay({
  response,
  config,
  db,
  kind,
  input,
  model,
  channels,
  plan,
  userId,
  translating = false,
}) {
  const maxOutputCap = translating
    ? Math.min(plan.maxOutputTokens, TRANSLATION_MAX_OUTPUT_TOKENS)
    : plan.maxOutputTokens;
  let payload = capOutput({ ...input, model: model.upstream }, kind, maxOutputCap);
  if (kind === 'chat/completions' && payload.stream)
    payload = {
      ...payload,
      stream_options: { ...(payload.stream_options ?? {}), include_usage: true },
    };
  const attempts = [model.channelId, model.backupChannelId]
    .map((id) => id && channels.get(id))
    .filter((channel) => channel && channel.active);
  if (!attempts.length)
    throw fail(503, '这个模型暂时不可用，请换一个模型。', 'channel_unavailable');

  const started = Date.now();
  const abort = new AbortController();
  const upstreamTimeoutMs = config.officialModel?.upstreamTimeoutMs ?? 180_000;
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, upstreamTimeoutMs);
  timeoutHandle.unref?.();
  let gone = false;
  response.on('close', () => {
    if (!response.writableEnded) {
      gone = true;
      abort.abort();
    }
  });
  const record = (channel, tokens, status, httpStatus) => {
    const { points, costMicros } =
      status === 'error' ? { points: 0, costMicros: 0 } : charge(model, tokens);
    return recordUsage(db, {
      userId,
      modelId: model.id,
      modelName: model.name,
      channelId: channel?.id,
      tokens,
      points,
      costMicros,
      status,
      httpStatus,
      latencyMs: Date.now() - started,
    }).catch((error) => console.error('usage', error));
  };
  const zero = { input: 0, cached: 0, output: 0, reasoning: 0, estimated: false };

  let upstream;
  let channel;
  try {
    for (const [index, candidate] of attempts.entries()) {
      const last = index === attempts.length - 1;
      try {
        const target = await assertSafeChannelTarget(upstreamUrl(candidate, kind), config);
        upstream = await fetch(target, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${openKey(config, candidate.key_cipher)}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
          redirect: 'manual',
          signal: abort.signal,
        });
        channel = candidate;
        // Never follow upstream 3xx redirects: a compromised or misconfigured channel could
        // bounce POST->GET to internal/IMDS endpoints that were not validated.
        if (upstream.status >= 300 && upstream.status < 400) {
          await record(candidate, zero, 'error', upstream.status);
          await upstream.body?.cancel().catch(() => {});
          if (!last) continue;
          throw fail(502, '模型服务返回了无效重定向，请稍后再试。', 'upstream_unreachable');
        }
        // A failing primary hands over to the backup before anything reached the user.
        if (upstream.status >= 500 && !last) {
          await record(candidate, zero, 'error', upstream.status);
          await upstream.body?.cancel().catch(() => {});
          continue;
        }
        break;
      } catch (error) {
        // Stopped before the model answered: the prompt has gone out, so it is paid for.
        if (gone && error?.code !== 'channel_blocked')
          return record(candidate, createMeter().finish(promptChars(input)), 'aborted', null);
        if (error?.code === 'upstream_unreachable') throw error;
        await record(candidate, zero, 'error', null);
        if (timedOut) throw fail(504, '模型服务响应超时，请稍后再试。', 'upstream_timeout');
        if (last) throw fail(502, '模型服务连接失败，请稍后再试。', 'upstream_unreachable');
      }
    }

    // Only relay JSON or SSE API responses verbatim; never echo arbitrary HTML/plain-text pages.
    const upstreamType = upstream.headers.get('content-type');
    if (!isAllowedUpstreamContentType(upstreamType)) {
      await upstream.body?.cancel().catch(() => {});
      await record(channel, zero, 'error', upstream.status);
      throw fail(502, '模型服务返回了非预期响应，请稍后再试。', 'upstream_invalid_response');
    }

    response.writeHead(upstream.status, {
      'content-type': upstreamType,
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const meter = createMeter();
    const decoder = new TextDecoder();
    let status = upstream.ok ? 'ok' : 'error';
    try {
      if (upstream.body)
        for await (const chunk of upstream.body) {
          if (gone) break;
          if (upstream.ok) meter.push(decoder.decode(chunk, { stream: true }));
          // Honor Node socket backpressure so slow clients never cause unbounded RAM buffering.
          if (!response.write(chunk) && !gone && !response.writableEnded) {
            await Promise.race([
              once(response, 'drain'),
              once(response, 'close'),
            ]).catch(() => {});
          }
        }
    } catch {
      if (!gone) status = 'error';
    }
    if (gone || timedOut) status = 'aborted';
    // A refused request is not charged; a stopped or broken one pays for what was produced.
    // The points are taken before the answer ends, so a balance read right after it is current.
    const tokens = upstream.ok ? meter.finish(promptChars(input)) : zero;
    await record(
      channel,
      tokens,
      upstream.ok ? (status === 'error' ? 'aborted' : status) : 'error',
      upstream.status,
    );
    if (!response.writableEnded) response.end();
  } finally {
    clearTimeout(timeoutHandle);
  }
}
