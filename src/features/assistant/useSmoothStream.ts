import { useEffect, useRef, useState } from 'react';
import { reducedMotion } from '../../platform/motion';

/**
 * Smooths bursty streaming text deltas into a Gemini / ChatGPT phrase-paced glide.
 *
 * - Initializes synchronously to the initial `target` so mounted/reopened messages render with
 *   zero delay.
 * - Releases text along natural phrase/word boundaries (rather than raw single-char typewriter
 *   ticks) so paired with optical dissolve (`sf-magic-tok`) the text materializes cleanly.
 * - Snaps immediately when `streaming` turns false, when text is replaced/shortened, or on large
 *   background catch-up bursts so latency never accumulates.
 */
const MAX_SMOOTH_BACKLOG = 900;
const CATCHUP_WINDOW_MS = 115;
const MIN_PHRASE_INTERVAL_MS = 34;

/** Snap a raw character advance forward to the nearest clean word/phrase boundary when nearby. */
function snapToPhraseBoundary(goal: string, start: number, desiredEnd: number): number {
  let end = Math.min(goal.length, desiredEnd);
  if (end >= goal.length) return goal.length;
  // Never split inside an ASCII word or number if the word ends within 10 chars.
  const prevChar = goal[end - 1];
  const nextChar = goal[end];
  if (/[A-Za-z0-9_]/.test(prevChar) && /[A-Za-z0-9_]/.test(nextChar)) {
    const rest = goal.slice(end, Math.min(goal.length, end + 12));
    const boundary = rest.search(/[^A-Za-z0-9_]/);
    if (boundary > 0) end += boundary;
  }
  // Prefer advancing at least 2 CJK chars together for natural phrase cadence.
  if (end - start === 1 && /[\u4e00-\u9fff]/.test(goal[start]) && end < goal.length) {
    if (/[\u4e00-\u9fff，。、：；！？]/.test(goal[end])) end += 1;
  }
  // Attach immediate trailing punctuation or whitespace cleanly.
  while (end < goal.length && /[，。、：；！？.,!?;: ]/.test(goal[end]) && end - desiredEnd < 3) {
    end += 1;
  }
  // Never slice between a UTF-16 surrogate pair.
  if (end < goal.length) {
    const code = goal.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end += 1;
  }
  return Math.min(goal.length, end);
}

export function useSmoothStream(target: string, streaming: boolean): string {
  const [displayed, setDisplayed] = useState(target);
  const shownRef = useRef(target);
  const targetRef = useRef(target);
  const frameRef = useRef<number | null>(null);
  const lastEmitRef = useRef(0);

  targetRef.current = target;

  useEffect(() => {
    const cancel = () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };

    if (!streaming || reducedMotion()) {
      cancel();
      if (shownRef.current !== target) {
        shownRef.current = target;
        setDisplayed(target);
      }
      return;
    }

    // Immediate snap if text was replaced, shortened, or jumped dramatically (e.g. tab resumed).
    if (
      !target.startsWith(shownRef.current) ||
      target.length <= shownRef.current.length ||
      target.length - shownRef.current.length > MAX_SMOOTH_BACKLOG
    ) {
      cancel();
      if (shownRef.current !== target) {
        shownRef.current = target;
        setDisplayed(target);
      }
      return;
    }

    if (frameRef.current !== null) return;
    lastEmitRef.current = performance.now() - MIN_PHRASE_INTERVAL_MS;

    const step = (now: number) => {
      const goal = targetRef.current;
      const current = shownRef.current;
      if (!goal.startsWith(current) || goal.length <= current.length) {
        frameRef.current = null;
        if (current !== goal) {
          shownRef.current = goal;
          setDisplayed(goal);
        }
        return;
      }
      const elapsed = now - lastEmitRef.current;
      const backlog = goal.length - current.length;
      // Hold micro-interval so phrases breathe smoothly unless backlog is large.
      if (elapsed < MIN_PHRASE_INTERVAL_MS && backlog < 80) {
        frameRef.current = requestAnimationFrame(step);
        return;
      }
      const dt = Math.min(64, Math.max(16, elapsed));
      lastEmitRef.current = now;
      const rawAdvance = Math.max(2, Math.ceil((backlog * dt) / CATCHUP_WINDOW_MS));
      const nextEnd = snapToPhraseBoundary(goal, current.length, current.length + rawAdvance);
      const next = goal.slice(0, nextEnd);
      shownRef.current = next;
      setDisplayed(next);
      if (next.length < goal.length) {
        frameRef.current = requestAnimationFrame(step);
      } else {
        frameRef.current = null;
      }
    };

    frameRef.current = requestAnimationFrame(step);
  }, [target, streaming]);

  useEffect(() => {
    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, []);

  if (!streaming || reducedMotion()) return target;
  if (!target.startsWith(displayed)) return target;
  return displayed;
}
