import { useEffect, useState } from 'react';

export type ViewportMode = 'phone' | 'rail' | 'tablet';

export function resolveViewportMode(width: number): ViewportMode {
  if (width >= 1024) return 'tablet';
  if (width >= 640) return 'rail';
  return 'phone';
}

/**
 * Tracks mobile screen size across three responsive breakpoints:
 * - `phone`  (< 640px): bottom 4-tab bar + single-pane views + bottom sheets
 * - `rail`   (640–1023px): foldable / small tablet 64px icon rail
 * - `tablet` (>= 1024px): full side rail + side-by-side Original/Translation PDF reader
 */
export function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(() =>
    resolveViewportMode(typeof window === 'undefined' ? 390 : window.innerWidth),
  );

  useEffect(() => {
    const update = () => setMode(resolveViewportMode(window.innerWidth));
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return mode;
}
