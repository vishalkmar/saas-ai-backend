import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';

import { env, isTest } from '../config/env.js';
import { getRedis } from '../lib/counter-store.js';
import { RateLimitError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('rate-limit');

/**
 * Rate limits, applied per credential rather than only per IP.
 *
 * IP alone is the wrong key for this platform: one office NAT would share a
 * budget across a customer's whole team, while an attacker with a handful of
 * addresses would get a fresh allowance from each. So an authenticated request
 * is keyed on the API key or user id, and only anonymous traffic falls back to
 * IP.
 *
 * Limits are deliberately different per surface (spec module 2.08):
 *
 *   auth      strict — brute-force protection
 *   api key   per-key, from the key's own `rateLimitPerMin`
 *   widget    generous per key, since one key serves a whole website
 *   general   a broad ceiling so no single caller can saturate the API
 */

function createStore(prefix) {
  const redis = getRedis();
  if (!redis) {
    // In-memory means the limit is per-instance. Fine for one process, wrong
    // for a scaled deployment — surfaced here rather than discovered later.
    if (!isTest) log.warn({ prefix }, 'Rate limiting is in-memory — set REDIS_URL before scaling out');
    return undefined;
  }
  return new RedisStore({ sendCommand: (...args) => redis.call(...args), prefix });
}

/**
 * `ipKeyGenerator` normalises IPv6 to a /64 subnet — without it, an attacker
 * with a routed IPv6 block gets a new bucket for every request.
 */
function keyByCredential(req) {
  if (req.auth?.kind === 'api_key') return `key:${req.auth.apiKeyId}`;
  if (req.auth?.kind === 'user') return `user:${req.auth.userId}`;
  return `ip:${ipKeyGenerator(req.ip ?? '')}`;
}

function baseOptions({ windowMs, limit, prefix, keyGenerator = keyByCredential }) {
  return {
    windowMs,
    limit,
    keyGenerator,
    store: createStore(prefix),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Every rejection goes through the platform's own error envelope, so an SDK
    // sees `RATE_LIMITED` here exactly as it would from any other failure.
    handler: (req, res, next, options) => {
      next(new RateLimitError(Math.ceil(options.windowMs / 1000)));
    },
    // Tests assert on behaviour, not on how many requests a suite happens to make.
    skip: () => isTest,
  };
}

/**
 * Login, refresh and password-reset endpoints.
 *
 * Keyed on IP *and* the submitted email, so one attacker cannot lock out a
 * legitimate user by hammering their address from elsewhere — the per-account
 * lockout in auth.service.js handles that case, and this handles volume.
 */
export const authLimiter = rateLimit(
  baseOptions({
    windowMs: 15 * 60_000,
    limit: 20,
    prefix: 'rl:auth:',
    keyGenerator: (req) => {
      const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase() : 'anonymous';
      return `${ipKeyGenerator(req.ip ?? '')}:${email}`;
    },
  }),
);

/** Password reset is more expensive than a login — it sends mail. */
export const passwordResetLimiter = rateLimit(
  baseOptions({ windowMs: 60 * 60_000, limit: 5, prefix: 'rl:pwreset:' }),
);

/** The broad ceiling applied to every /v1 route. */
export const globalLimiter = rateLimit(
  baseOptions({ windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX, prefix: 'rl:global:' }),
);

/**
 * Chat and other API-key traffic, using each key's own configured budget so a
 * plan upgrade can raise it without a deploy.
 */
export const apiKeyLimiter = rateLimit({
  ...baseOptions({ windowMs: 60_000, limit: 60, prefix: 'rl:apikey:' }),
  limit: (req) => req.auth?.apiKey?.rateLimitPerMin ?? 60,
});
