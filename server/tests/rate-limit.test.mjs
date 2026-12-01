import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../src/rate-limit.mjs';

test('sliding window allows up to the limit, computes retryAfter, and recovers', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, maxKeys: 4 });
  const t0 = 1_000_000;
  assert.deepEqual(limiter.take('u1', 2, t0), { allowed: true, retryAfter: 0 });
  assert.deepEqual(limiter.take('u1', 2, t0 + 10_000), { allowed: true, retryAfter: 0 });
  const blocked = limiter.take('u1', 2, t0 + 15_000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfter, 45);
  assert.equal(limiter.count('u1', t0 + 15_000), 2);
  // Once the first event ages out, a new event fits.
  assert.deepEqual(limiter.take('u1', 2, t0 + 60_000), { allowed: true, retryAfter: 0 });
});

test('peek checks without consuming and clear resets one or all keys', () => {
  const limiter = createRateLimiter({ windowMs: 10_000 });
  const t0 = 500_000;
  limiter.record('a', t0);
  limiter.record('b', t0);
  assert.equal(limiter.peek('a', 1, t0).allowed, false);
  assert.equal(limiter.count('a', t0), 1);
  limiter.clear('a');
  assert.equal(limiter.count('a', t0), 0);
  assert.equal(limiter.count('b', t0), 1);
  limiter.clear();
  assert.equal(limiter.count('b', t0), 0);
});

test('expired keys are evicted once map size exceeds maxKeys', () => {
  const limiter = createRateLimiter({ windowMs: 1_000, maxKeys: 2 });
  limiter.record('old-1', 100);
  limiter.record('old-2', 200);
  limiter.record('fresh', 5_000);
  assert.equal(limiter.count('old-1', 5_000), 0);
  assert.equal(limiter.count('fresh', 5_000), 1);
});
