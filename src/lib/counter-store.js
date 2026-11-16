import Redis from 'ioredis';

import { env, isTest } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('counter-store');

/**
 * A tiny expiring counter, used for login lockout and rate limiting.
 *
 * Backed by Redis when `REDIS_URL` is set, and by an in-process Map otherwise.
 * The distinction matters: with more than one API instance, an in-memory
 * counter means an attacker gets `LOGIN_MAX_ATTEMPTS` tries *per instance*, so
 * the memory store is a development convenience only. `describeBackend()` is
 * reported at boot so a production deploy without Redis is visible rather than
 * silently weaker.
 */

let redis = null;

/** @type {Map<string, {count: number, expiresAt: number}>} */
const memory = new Map();

export function getRedis() {
  if (redis || isTest || !env.REDIS_URL) return redis;

  redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 2,
    lazyConnect: false,
    /*
     * Fail fast while disconnected (Phase 30). With the offline queue on, a
     * command issued during an outage waits through every reconnect attempt
     * before failing — seconds per request, on a client that sits in front of
     * every API call through the rate limiter. Every caller here already
     * falls back to memory on an error; it should get that error at once.
     */
    enableOfflineQueue: false,
    // Never let a Redis outage take auth down: callers fall back to memory.
    retryStrategy: (times) => Math.min(times * 200, 3000),
  });

  redis.on('error', (error) => log.warn({ err: error }, 'Redis error — falling back to memory store'));
  return redis;
}

export function describeBackend() {
  return getRedis() ? 'redis' : 'memory';
}

function sweepMemory() {
  const now = Date.now();
  for (const [key, entry] of memory) {
    if (entry.expiresAt <= now) memory.delete(key);
  }
}

/**
 * Increment `key` and return the new count. The TTL is set on first increment
 * and not extended afterwards, so a lockout window is fixed-length rather than
 * sliding forward with every further attempt.
 *
 * @param {string} key
 * @param {number} windowMs
 * @returns {Promise<number>}
 */
export async function increment(key, windowMs) {
  const client = getRedis();

  if (client) {
    try {
      const [[, count]] = await client.multi().incr(key).pexpire(key, windowMs, 'NX').exec();
      return Number(count);
    } catch (error) {
      log.warn({ err: error, key }, 'Redis increment failed — using memory store');
    }
  }

  if (memory.size > 10_000) sweepMemory();

  const now = Date.now();
  const existing = memory.get(key);
  if (existing && existing.expiresAt > now) {
    existing.count += 1;
    return existing.count;
  }

  memory.set(key, { count: 1, expiresAt: now + windowMs });
  return 1;
}

/** @param {string} key @returns {Promise<number>} */
export async function peek(key) {
  const client = getRedis();
  if (client) {
    try {
      return Number((await client.get(key)) ?? 0);
    } catch {
      /* fall through to memory */
    }
  }
  const entry = memory.get(key);
  return entry && entry.expiresAt > Date.now() ? entry.count : 0;
}

/** @param {string} key */
export async function reset(key) {
  const client = getRedis();
  if (client) {
    try {
      await client.del(key);
    } catch {
      /* fall through to memory */
    }
  }
  memory.delete(key);
}

/** @param {string} key @returns {Promise<number>} seconds until the window ends */
export async function ttlSeconds(key) {
  const client = getRedis();
  if (client) {
    try {
      const ms = await client.pttl(key);
      return ms > 0 ? Math.ceil(ms / 1000) : 0;
    } catch {
      /* fall through to memory */
    }
  }
  const entry = memory.get(key);
  if (!entry) return 0;
  return Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000));
}

export async function closeCounterStore() {
  const client = redis;
  redis = null;
  if (client) await client.quit().catch(() => {});
  memory.clear();
}
