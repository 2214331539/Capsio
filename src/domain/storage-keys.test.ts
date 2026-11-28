import { describe, expect, it } from 'vitest';
import { storageKeys } from './storage-keys';

describe('storage keys', () => {
  const fixed = Object.values(storageKeys).filter((key) => typeof key === 'string');
  const made = Object.values(storageKeys)
    .filter((key) => typeof key === 'function')
    .map((key) => key('x'));

  it('are all distinct capsio keys', () => {
    const all = [...fixed, ...made];
    expect(new Set(all).size).toBe(all.length);
    for (const key of all) expect(key).toMatch(/^capsio\./);
  });

  it('keep the names people already have data under', () => {
    expect(storageKeys.ui).toBe('capsio.ui.v2');
    expect(storageKeys.preferences).toBe('capsio.preferences.v1');
    expect(storageKeys.readerPage('p1')).toBe('capsio.reader.p1');
    expect(storageKeys.previewWorkspace).toBe('capsio.mvp.preview.workspace.v1');
  });
});
