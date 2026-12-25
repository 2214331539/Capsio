import { useCallback, useState } from 'react';
import { readStorage, writeStorage } from '../platform/storage';

export type SharedReadingTint = 'default' | 'sepia' | 'dark';

export const SHARED_TINT_ORDER: readonly SharedReadingTint[] = ['default', 'sepia', 'dark'];

export function nextReadingTint(current: SharedReadingTint): SharedReadingTint {
  return SHARED_TINT_ORDER[(SHARED_TINT_ORDER.indexOf(current) + 1) % SHARED_TINT_ORDER.length];
}

/** Shared reading tint state with optional local persistence, reused by desktop and mobile PDF readers. */
export function useReaderTint(storageKey?: string) {
  const [tint, setTint] = useState<SharedReadingTint>(() => {
    if (!storageKey) return 'default';
    const saved = readStorage(storageKey);
    return saved === 'sepia' || saved === 'dark' ? saved : 'default';
  });

  const cycleTint = useCallback(() => {
    setTint((prev) => {
      const next = nextReadingTint(prev);
      if (storageKey) writeStorage(storageKey, next);
      return next;
    });
  }, [storageKey]);

  return { tint, setTint, cycleTint };
}
