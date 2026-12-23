import { createHash } from 'node:crypto';

import rateLimit, { ipKeyGenerator, MemoryStore } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';

import { env, isTest } from '../config/env.js';
import { getRedis } from '../lib/counter-store.js';
import { RateLimitError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { getLimit } from '../services/entitlement.service.js';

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
  return new FailoverStore(new RedisStore({ sendCommand: (...args) => redis.call(...args), prefix }), prefix);
}

/**
 * Redis when it answers, this process's memory when it does not (Phase 30).
 *
 * Before this, a Redis outage turned every request into a 500: the limiter is
 * mounted in front of all of `/v1`, its store threw, and the error handler
 * answered for it — health checks included. Failing **open** (no limit) would
 * be the opposite mistake: the login limiter is the brute-force protection,
 * and an attacker who can knock Redis over should not get unlimited guesses.
 *
 * So each call falls back to an in-memory count. During an outage limits are
 * per-instance rather than shared — looser than intended across a fleet, never
 * absent — and they return to Redis on the next call that succeeds.
 */
export class FailoverStore {
  /** After a failure, how long to count in memory before trying Redis again. */
  static RETRY_AFTER_MS = 30_000;

  constructor(primary, prefix) {
    this.primary = primary;
    this.fallback = new MemoryStore();
    this.prefix = prefix;
    this.failing = false;
    this.retryAt = 0;
  }

  init(options) {
    /*
     * The Redis store loads its Lua scripts here, asynchronously, and nothing
     * awaits it. With Redis down at boot that rejection went unhandled and the
     * process-level handler shut the API down. The scripts are reloaded on
     * the first call that needs them, so a failure here is only worth a log.
     */
    Promise.resolve(this.primary.init?.(options)).catch((error) => {
      // Not a reason to open the circuit: at boot the connection is often
      // still being made. The first real call will find out either way.
      log.warn({ err: error.message, prefix: this.prefix }, 'Rate limit store not ready at start');
    });
    this.fallback.init(options);
  }

  async run(method, key) {
    // A circuit breaker: while Redis is known to be down, do not make every
    // request wait to find that out again.
    if (this.failing && Date.now() < this.retryAt) return this.fallback[method](key);

    try {
      const result = await this.primary[method](key);
      if (this.failing) log.info({ prefix: this.prefix }, 'Rate limit store recovered');
      this.failing = false;
      return result;
    } catch (error) {
      if (!this.failing) {
        log.error({ err: error, prefix: this.prefix }, 'Rate limit store failed — counting in memory');
      }
      this.failing = true;
      this.retryAt = Date.now() + FailoverStore.RETRY_AFTER_MS;
      return this.fallback[method](key);
    }
  }

  increment(key) {
    return this.run('increment', key);
  }

  decrement(key) {
    return this.run('decrement', key);
  }

  resetKey(key) {
    return this.run('resetKey', key);
  }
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

const enforceInTests = process.env.RATE_LIMITS_IN_TESTS === 'true';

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
    // Tests assert on behaviour, not on how many requests a suite happens to
    // make. The load suite turns limits back on (tests/load/setup.js): holding
    // a budget under contention is one of the things it is there to prove.
    skip: () => isTest && !enforceInTests,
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
      // Signed in (change password, two-step set-up): the account is the
      // bucket, so colleagues behind one office IP do not share 20 tries.
      if (req.auth?.kind === 'user') return `user:${req.auth.userId}`;
      // The second sign-in step carries a challenge, earned with a password.
      // Only on those routes (security phase): anywhere else a made-up
      // `challenge` field would buy a fresh bucket per request.
      if (/\/2fa(\/resend)?$/.test(req.path) && typeof req.body?.challenge === 'string') {
        const digest = createHash('sha256').update(req.body.challenge).digest('hex').slice(0, 32);
        return `${ipKeyGenerator(req.ip ?? '')}:challenge:${digest}`;
      }
      // Admin sign-in sends a Login ID or email as `login` (Phase 40.3).
      const name = req.body?.login ?? req.body?.email;
      const who = typeof name === 'string' ? name.trim().toLowerCase() : 'anonymous';
      return `${ipKeyGenerator(req.ip ?? '')}:${who}`;
    },
  }),
);

/**
 * Security phase: a ceiling per address across *all* names, on top of
 * `authLimiter`. Keyed by IP + name alone, one client could try one password
 * against thousands of accounts (password spraying), 20 each.
 */
export const authIpLimiter = rateLimit(
  baseOptions({ windowMs: 15 * 60_000, limit: 60, prefix: 'rl:authip:', keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip ?? '')}` }),
);

/**
 * Keeping a session alive (2026-12-22): every page load and every token renewal.
 *
 * It used to share `authLimiter`, whose key is IP + the name typed — and a
 * refresh types no name, so everybody behind one office address shared twenty
 * refreshes per quarter hour, and the twenty-first person was signed out for
 * fifteen minutes. A refresh token is 32 random bytes: limiting tries buys no
 * protection against guessing it. What is limited is load — per session, and a
 * generous ceiling per address for made-up session ids.
 */
export const refreshLimiter = rateLimit(
  baseOptions({
    windowMs: 15 * 60_000,
    limit: 120,
    prefix: 'rl:refresh:',
    keyGenerator: (req) => {
      const presented = req.cookies?.refresh_token ?? req.body?.refreshToken;
      const session = typeof presented === 'string' ? presented.split('.')[0].slice(0, 64) : '';
      return session ? `session:${session}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;
    },
  }),
);
export const refreshIpLimiter = rateLimit(
  baseOptions({ windowMs: 15 * 60_000, limit: 3000, prefix: 'rl:refreship:', keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip ?? '')}` }),
);

/** Password reset is more expensive than a login — it sends mail. */
export const passwordResetLimiter = rateLimit(
  baseOptions({ windowMs: 60 * 60_000, limit: 5, prefix: 'rl:pwreset:' }),
);

/** Phase 48.7: website sign-ups per address per hour — each sends mail and may make a workspace. */
export const signupLimiter = rateLimit(baseOptions({ windowMs: 60 * 60_000, limit: 10, prefix: 'rl:signup:' }));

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
  // Phase 48.13: the key's own budget, never above its plan's requests a minute.
  limit: async (req) => {
    const own = req.auth?.apiKey?.rateLimitPerMin ?? 60;
    if (!req.auth?.tenantId) return own;
    const plan = await getLimit(req.auth.tenantId, 'api_requests_per_minute').catch(() => null);
    return !plan || plan.unlimited ? own : Math.max(1, Math.min(own, plan.value));
  },
});

/**
 * A limiter for one route group, on the shared store (Phase 30).
 *
 * The public signing page, the lead form and the widget used to build their
 * own limiters with the library's default in-memory store — per instance, and
 * forgotten by every restart. They go through here now, so they share Redis,
 * the failover above and the platform's error envelope.
 *
 * @param {object} options
 * @param {number} options.windowMs
 * @param {number} options.limit
 * @param {string} options.prefix
 * @param {(req: import('express').Request) => string} [options.keyGenerator]
 */
export function createLimiter({ windowMs, limit, prefix, keyGenerator }) {
  return rateLimit(baseOptions({ windowMs, limit, prefix, keyGenerator }));
}

/** Anonymous traffic, by address. */
export const byIp = (req) => `ip:${ipKeyGenerator(req.ip ?? '')}`;

/**
 * Model-backed dashboard routes — chat, voice turns, the playground.
 *
 * Each call costs real money (Phase 29). The global ceiling is 300 a minute
 * per user, which is a lot of model calls from one browser tab; a person
 * typing does not send more than one every couple of seconds.
 */
export const chatLimiter = createLimiter({ windowMs: 60_000, limit: 30, prefix: 'rl:chat:' });
