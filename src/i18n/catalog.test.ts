import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SHORTCUT_COMMANDS } from '../platform/shortcuts';
import { errorMessage } from '../domain/errors';
import { parseStructuredError, STRUCTURED_ERROR_PREFIX, translateError } from './index';
import { setPreferences } from './preferences';
import catalog from './messages.json';

// `t()` looks a message up by its key or by either translation.
const known = new Set(Object.entries(catalog).flatMap(([key, pair]) => [key, ...pair]));

const sources = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  .map((file) => [file.replaceAll('\\', '/'), readFileSync(join('src', file), 'utf8')] as const);

it('has an entry for every literal t() key', () => {
  const call = /(?<![\w.$])t\(\s*(['"])((?:(?!\1)[^\\]|\\.)*)\1/g;
  const missing = sources.flatMap(([file, source]) =>
    [...source.matchAll(call)]
      .map((match) => match[2].replace(/\\(.)/g, '$1'))
      .filter((key) => !known.has(key))
      .map((key) => `${file}: ${key}`),
  );
  expect(missing).toEqual([]);
});

it('has an entry for labels translated at render time', () => {
  const labels = SHORTCUT_COMMANDS.flatMap((item) => [item.label, item.description]);
  expect(labels.filter((label) => !known.has(label))).toEqual([]);
});

it('has an English translation for every entry', () => {
  const untranslated = Object.entries(catalog)
    .filter(([, pair]) => /\p{Script=Han}/u.test(pair[1]))
    .map(([key]) => key);
  expect(untranslated).toEqual([]);
});

it('decodes structured Rust CAPSIO_ERR envelopes across Chinese and English', () => {
  const wire = `${STRUCTURED_ERROR_PREFIX}${JSON.stringify({
    code: 'ai.http_error',
    params: { status: '503' },
    message: '模型服务返回 HTTP 503，请检查服务状态。',
  })}`;
  expect(parseStructuredError(wire)).toEqual({
    code: 'ai.http_error',
    params: { status: '503' },
    message: '模型服务返回 HTTP 503，请检查服务状态。',
  });
  setPreferences({ language: 'zh-CN' });
  expect(translateError(wire)).toBe('模型服务返回 HTTP 503，请检查服务状态。');
  expect(errorMessage(wire)).toBe('模型服务返回 HTTP 503，请检查服务状态。');
  setPreferences({ language: 'en' });
  expect(translateError(wire)).toBe('Model service returned HTTP 503. Check the service status.');
  expect(errorMessage(new Error(wire))).toBe(
    'Model service returned HTTP 503. Check the service status.',
  );
  // Unknown structured codes fall back gracefully to their fallback message.
  const unknown = `${STRUCTURED_ERROR_PREFIX}${JSON.stringify({
    code: 'future.unknown_code',
    message: '服务响应超过大小限制。',
  })}`;
  expect(translateError(unknown)).toBe('Service response exceeds the size limit.');
  setPreferences({ language: 'zh-CN' });
});
