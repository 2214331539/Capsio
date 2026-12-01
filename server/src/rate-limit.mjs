// Bounded in-memory sliding-window rate limiter shared by server routes.
// The collaboration service runs as one process; maps sweep expired entries
// once they grow past `maxKeys` so idle addresses cannot exhaust memory.

export function createRateLimiter({ windowMs, maxKeys = 10_000 }) {
  const buckets = new Map();

  function sweep(now) {
    if (buckets.size <= maxKeys) return;
    for (const [key, times] of buckets) {
      if (times.every((at) => now - at >= windowMs)) buckets.delete(key);
    }
  }

  function recent(key, now = Date.now()) {
    const times = (buckets.get(key) ?? []).filter((at) => now - at < windowMs);
    if (times.length) buckets.set(key, times);
    else buckets.delete(key);
    return times;
  }

  return {
    /** Number of events recorded for `key` inside the current sliding window. */
    count(key, now = Date.now()) {
      return recent(key, now).length;
    },

    /** Checks `limit` without recording an event; returns `{ allowed, retryAfter }`. */
    peek(key, limit, now = Date.now()) {
      const times = recent(key, now);
      if (times.length >= limit) {
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((windowMs - (now - times[0])) / 1000)),
        };
      }
      return { allowed: true, retryAfter: 0 };
    },

    /** Records one event for `key` without checking a cap. */
    record(key, now = Date.now()) {
      const times = recent(key, now);
      times.push(now);
      buckets.set(key, times);
      sweep(now);
    },

    /** Checks `limit` and records an event if allowed; returns `{ allowed, retryAfter }`. */
    take(key, limit, now = Date.now()) {
      const check = this.peek(key, limit, now);
      if (!check.allowed) return check;
      this.record(key, now);
      return check;
    },

    /** Clears one key, or every key when omitted. */
    clear(key) {
      if (key === undefined) buckets.clear();
      else buckets.delete(key);
    },
  };
}
