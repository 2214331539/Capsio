/**
 * Safe access to browser localStorage. Every key lives in `domain/storage-keys.ts`;
 * callers outside `platform/` and `i18n/` go through these helpers so storage errors
 * (quota, restricted WebView storage, corrupt JSON) are handled consistently in one place.
 */

export function readStorage(key: string, onError: string | null = null): string | null {
  try {
    return typeof localStorage === 'undefined' ? onError : localStorage.getItem(key);
  } catch {
    return onError;
  }
}

export function writeStorage(key: string, value: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeStorage(key: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function readStorageJson<T>(key: string, fallback: T): T {
  const raw = readStorage(key);
  if (raw === null) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed === null ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

export function writeStorageJson(key: string, value: unknown): boolean {
  try {
    return writeStorage(key, JSON.stringify(value));
  } catch {
    return false;
  }
}
