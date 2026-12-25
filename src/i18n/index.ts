import catalog from './messages.json';
import { getPreferences } from './preferences';

const messages: Record<string, string[]> = { ...catalog };
const singular: Record<string, string> = {
  '{count} 个项目': '{count} project',
  '{count} 篇文献': '{count} paper',
  '{count} 篇笔记': '{count} note',
  '{count} 行': '{count} line',
  '{count} 条 · 手动记录': '{count} record · Manual',
  '已选 {count} 字符': '{count} character selected',
  '{count} 个变更 · 状态来自项目 Git 仓库': '{count} change · From the project Git repository',
};
for (const entry of Object.values(catalog)) {
  messages[entry[0]] ??= entry;
  messages[entry[1]] ??= entry;
}

/** Wire prefix emitted by Rust `AppError::to_ipc_string` for coded IPC errors. */
export const STRUCTURED_ERROR_PREFIX = 'CAPSIO_ERR:';

export type StructuredError = {
  code: string;
  params?: Record<string, string | number>;
  message?: string;
};

/** Parses a `CAPSIO_ERR:{...}` wire string or structured error object, if present. */
export function parseStructuredError(input: unknown): StructuredError | null {
  if (!input) return null;
  if (
    typeof input === 'object' &&
    'code' in input &&
    typeof (input as StructuredError).code === 'string'
  ) {
    const obj = input as StructuredError;
    return { code: obj.code, params: obj.params, message: obj.message };
  }
  if (typeof input !== 'string') return null;
  const idx = input.indexOf(STRUCTURED_ERROR_PREFIX);
  if (idx < 0) return null;
  const raw = input.slice(idx + STRUCTURED_ERROR_PREFIX.length).trim();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      'code' in parsed &&
      typeof (parsed as StructuredError).code === 'string'
    ) {
      const obj = parsed as StructuredError;
      return {
        code: obj.code,
        params: obj.params && typeof obj.params === 'object' ? obj.params : undefined,
        message: typeof obj.message === 'string' ? obj.message : undefined,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/** Only call for product-owned text, never for research content or file names. */
export function t(key: string, values: Record<string, string | number> = {}): string {
  const english = getPreferences().language === 'en';
  const translated =
    (english && values.count === 1 ? singular[key] : undefined) ??
    messages[key]?.[english ? 1 : 0] ??
    key;
  return translated.replace(/\{(\w+)\}/g, (match, name: string) => String(values[name] ?? match));
}
export const locale = () => (getPreferences().language === 'en' ? 'en-US' : 'zh-CN');

const errorPatterns = Object.entries(catalog)
  .filter(([key]) => /\{\w+\}/.test(key))
  .map(([key]) => {
    const names: string[] = [];
    const escaped = key
      .replace(/[.*+?^$()|[\]\\]/g, '\\$&')
      .replace(/\{(\w+)\}/g, (_, name: string) => {
        names.push(name);
        return '(.+?)';
      });
    return { key, names, pattern: new RegExp(`^${escaped}$`, 's') };
  });

/** Localizes structured error codes and owned error messages while retaining external technical details. */
export function translateError(input: string | StructuredError | null | undefined): string {
  if (!input) return '';
  const structured = parseStructuredError(input);
  if (structured) {
    const catalogKey = `err.${structured.code}`;
    if (messages[catalogKey]) {
      return t(catalogKey, structured.params);
    }
    if (structured.message) {
      return translateError(structured.message);
    }
    return structured.code;
  }
  if (typeof input !== 'string') return '';
  if (messages[input]) return t(input);
  for (const { key, names, pattern } of errorPatterns) {
    const match = input.match(pattern);
    if (match)
      return t(key, Object.fromEntries(names.map((name, index) => [name, match[index + 1]])));
  }
  return input;
}
