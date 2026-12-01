import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readStorage,
  readStorageJson,
  removeStorage,
  writeStorage,
  writeStorageJson,
} from './storage';

describe('platform/storage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('reads, writes, and removes plain string values', () => {
    expect(readStorage('capsio.test.key')).toBeNull();
    expect(writeStorage('capsio.test.key', 'hello')).toBe(true);
    expect(readStorage('capsio.test.key')).toBe('hello');
    expect(removeStorage('capsio.test.key')).toBe(true);
    expect(readStorage('capsio.test.key')).toBeNull();
  });

  it('reads and writes JSON values and falls back on missing, null, or invalid JSON', () => {
    expect(readStorageJson('capsio.test.json', { count: 0 })).toEqual({ count: 0 });
    expect(writeStorageJson('capsio.test.json', { count: 3 })).toBe(true);
    expect(readStorageJson('capsio.test.json', { count: 0 })).toEqual({ count: 3 });

    localStorage.setItem('capsio.test.json', '{broken');
    expect(readStorageJson('capsio.test.json', { count: 0 })).toEqual({ count: 0 });

    localStorage.setItem('capsio.test.json', 'null');
    expect(readStorageJson('capsio.test.json', { count: 0 })).toEqual({ count: 0 });
  });

  it('swallows storage access and quota errors without throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });

    expect(readStorage('capsio.test.key')).toBeNull();
    expect(readStorage('capsio.test.key', 'done')).toBe('done');
    expect(readStorageJson('capsio.test.json', ['fallback'])).toEqual(['fallback']);
    expect(writeStorage('capsio.test.key', 'value')).toBe(false);
    expect(writeStorageJson('capsio.test.json', { a: 1 })).toBe(false);
    expect(removeStorage('capsio.test.key')).toBe(false);
  });
});
