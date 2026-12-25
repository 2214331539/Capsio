import { parseStructuredError, translateError } from '../i18n';

/**
 * The text of a thrown value: decodes structured Rust `CAPSIO_ERR:` payloads into
 * localized messages, otherwise returns an Error's message or its string form.
 */
export const errorMessage = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  if (raw !== null) {
    return parseStructuredError(raw) ? translateError(raw) : raw;
  }
  const structured = parseStructuredError(error);
  if (structured) return translateError(structured);
  return String(error);
};
