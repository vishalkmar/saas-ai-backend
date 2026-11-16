import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FailoverStore } from '../../src/middleware/rate-limit.middleware.js';

/**
 * Phase 30, module 30.05 — rate limits survive a Redis outage.
 *
 * Found while hardening: with Redis down, the store threw, the limiter in
 * front of all of `/v1` turned every request into a 500, and an unhandled
 * rejection from the store's start-up shut the process down. The fix must
 * neither fail closed (an outage takes the API down) nor fail open (an outage
 * removes brute-force protection).
 */

const options = { windowMs: 60_000, limit: 3 };

function brokenRedis() {
  return {
    init: vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }),
    increment: vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }),
    decrement: vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }),
    resetKey: vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('FailoverStore', () => {
  it('does not leave a start-up failure unhandled', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    const store = new FailoverStore(brokenRedis(), 'rl:test:');
    store.init(options);
    await sleep(10);

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('keeps counting in memory when Redis fails — limited, not unlimited', async () => {
    const store = new FailoverStore(brokenRedis(), 'rl:test:');
    store.init(options);

    const hits = [];
    for (let i = 0; i < 4; i += 1) hits.push((await store.increment('ip:1')).totalHits);

    expect(hits).toEqual([1, 2, 3, 4]);
  });

  it('stops asking a dead Redis on every request, and tries again later', async () => {
    vi.useFakeTimers();
    const redis = brokenRedis();
    const store = new FailoverStore(redis, 'rl:test:');
    store.init(options);

    await store.increment('k');
    await store.increment('k');
    await store.increment('k');
    expect(redis.increment).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(FailoverStore.RETRY_AFTER_MS + 1);
    redis.increment.mockResolvedValueOnce({ totalHits: 9, resetTime: new Date() });

    expect((await store.increment('k')).totalHits).toBe(9);
    expect(store.failing).toBe(false);
  });

  it('uses Redis when Redis works', async () => {
    const redis = {
      init: vi.fn(async () => {}),
      increment: vi.fn(async () => ({ totalHits: 7, resetTime: new Date() })),
      decrement: vi.fn(async () => {}),
      resetKey: vi.fn(async () => {}),
    };
    const store = new FailoverStore(redis, 'rl:test:');
    store.init(options);

    expect((await store.increment('k')).totalHits).toBe(7);
    expect(redis.increment).toHaveBeenCalledWith('k');
  });
});
