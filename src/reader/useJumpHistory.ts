import { useCallback, useRef, useState } from 'react';

export type JumpSpot = { page: number; top: number; left: number };

const MAX_HISTORY = 20;

/** Bounded Back / Forward reading-location stack (for citation jumps, outline clicks, and find). */
export function useJumpHistory() {
  const backRef = useRef<JumpSpot[]>([]);
  const forwardRef = useRef<JumpSpot[]>([]);
  const [counts, setCounts] = useState({ back: 0, forward: 0 });

  const sync = () =>
    setCounts({ back: backRef.current.length, forward: forwardRef.current.length });

  const record = useCallback((from: JumpSpot, targetPage: number) => {
    if (from.page === targetPage) return;
    const prev = backRef.current[backRef.current.length - 1];
    if (prev && prev.page === from.page && Math.abs(prev.top - from.top) < 24) return;
    backRef.current = [...backRef.current.slice(-(MAX_HISTORY - 1)), { ...from }];
    forwardRef.current = [];
    sync();
  }, []);

  const stepBack = useCallback((current: JumpSpot): JumpSpot | null => {
    const target = backRef.current.pop();
    if (!target) return null;
    forwardRef.current = [...forwardRef.current.slice(-(MAX_HISTORY - 1)), { ...current }];
    sync();
    return target;
  }, []);

  const stepForward = useCallback((current: JumpSpot): JumpSpot | null => {
    const target = forwardRef.current.pop();
    if (!target) return null;
    backRef.current = [...backRef.current.slice(-(MAX_HISTORY - 1)), { ...current }];
    sync();
    return target;
  }, []);

  const reset = useCallback(() => {
    if (!backRef.current.length && !forwardRef.current.length) return;
    backRef.current = [];
    forwardRef.current = [];
    sync();
  }, []);

  return {
    canGoBack: counts.back > 0,
    canGoForward: counts.forward > 0,
    record,
    stepBack,
    stepForward,
    reset,
  };
}
