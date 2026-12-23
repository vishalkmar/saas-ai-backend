import { createHash, createHmac, randomBytes } from 'node:crypto';

import { ipKeyGenerator } from 'express-rate-limit';

import { env, isTest } from '../config/env.js';
import * as counters from '../lib/counter-store.js';
import { safeEqual } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { purposeKey } from '../services/token.service.js';

const log = createLogger('bot-guard');

/**
 * A proof-of-work challenge for anonymous browser forms (security phase).
 *
 * The idea is the one behind the "checking your browser" page of AWS WAF's
 * challenge action and Cloudflare's managed challenge: when a request to a
 * form an attacker would automate (sign-in, password reset, contact) looks
 * scripted or arrives too often, the API answers `428 BOT_CHALLENGE` with a
 * signed puzzle. The web app solves it in the background — find a number whose
 * SHA-256 with the puzzle has N leading zero bits, about a second of work —
 * and sends the request again with the answer. A person notices nothing; a
 * script that fires thousands of attempts pays a second of CPU for each, and a
 * plain `curl` loop stops outright.
 *
 * What makes the puzzle hard to cheat:
 * - it is HMAC-signed, so it cannot be invented or made easier;
 * - it names the client's IP (hashed) and the form, so one solved puzzle cannot
 *   be passed around or reused elsewhere;
 * - it expires in two minutes and is accepted once;
 * - the busier a client gets, the harder its puzzles become.
 *
 * It is a speed bump, not a wall: the real protections are the rate limits,
 * lockouts and the edge WAF (docs/security.md). It never applies to API-key
 * traffic, the widget, or webhooks — those are machines by design.
 */

const AUTOMATION_UA =
  /curl|wget|python|aiohttp|httpx|scrapy|go-http-client|java\/|okhttp|libwww|perl|ruby|php|node-fetch|axios|undici|postman|insomnia|headless|phantomjs|selenium|puppeteer|playwright|httpclient|crawler|spider|scraper|\bbot\b/i;

/** Requests per IP per window before a puzzle is asked for, by form. */
const SCOPES = {
  login: { soft: 6, windowMs: 10 * 60_000 },
  reset: { soft: 3, windowMs: 60 * 60_000 },
  contact: { soft: 3, windowMs: 60 * 60_000 },
  // Phase 48.7: a sign-up creates a workspace and sends mail.
  signup: { soft: 3, windowMs: 60 * 60_000 },
};

const CHALLENGE_TTL_MS = 2 * 60_000;

let enabledOverride = null;
/** Test seam only. */
export function __setBotGuardForTests(value) {
  if (!isTest) throw new Error('__setBotGuardForTests is a test seam.');
  enabledOverride = value === null ? null : Boolean(value);
}
const enabled = () => enabledOverride ?? env.BOT_GUARD_ENABLED;

export class BotChallengeError extends AppError {
  constructor(challenge, difficulty) {
    super({
      code: 'BOT_CHALLENGE',
      message: 'Please wait a moment while we check your browser.',
      status: 428,
      details: { challenge, difficulty, algorithm: 'sha256-leading-zero-bits' },
    });
  }
}

// IPv6 normalised to its /64, like the rate limiters: rotating addresses inside
// one allocation must not buy a fresh counter or a puzzle that fits elsewhere.
const ipTag = (ip) => createHash('sha256').update(ipKeyGenerator(String(ip ?? ''))).digest('base64url').slice(0, 16);
const sign = (payload) => createHmac('sha256', purposeKey('bot-guard')).update(payload).digest('base64url');

export function issuePuzzle({ scope, ip, difficulty }) {
  const payload = Buffer.from(
    JSON.stringify({ n: randomBytes(12).toString('base64url'), s: scope, i: ipTag(ip), d: difficulty, e: Date.now() + CHALLENGE_TTL_MS }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** Leading zero bits of a digest. */
export function leadingZeroBits(buffer) {
  let bits = 0;
  for (const byte of buffer) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

/**
 * Check a `x-bot-proof: <challenge>:<answer>` header.
 * @returns {Promise<boolean>}
 */
export async function verifyProof(header, { scope, ip, minDifficulty }) {
  if (typeof header !== 'string' || header.length > 600) return false;
  const split = header.lastIndexOf(':');
  if (split <= 0) return false;
  const challenge = header.slice(0, split);
  const answer = header.slice(split + 1);
  if (!/^\d{1,12}$/.test(answer)) return false;

  const [payload, signature] = challenge.split('.');
  if (!payload || !signature || !safeEqual(sign(payload), signature)) return false;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (claims.s !== scope || claims.i !== ipTag(ip) || claims.e < Date.now() || claims.d < minDifficulty) return false;

  const digest = createHash('sha256').update(`${challenge}:${answer}`).digest();
  if (leadingZeroBits(digest) < claims.d) return false;

  // Once only: a solved puzzle is not a pass for a thousand requests.
  const uses = await counters.increment(`bot:spent:${claims.n}`, CHALLENGE_TTL_MS);
  return uses === 1;
}

/** @param {'login'|'reset'|'contact'|'signup'} scope */
export function botGuard(scope) {
  const rule = SCOPES[scope];
  if (!rule) throw new Error(`Unknown bot-guard scope: ${scope}`);

  return async (req, _res, next) => {
    if (!enabled()) return next();
    try {
      const ua = req.get('user-agent') ?? '';
      const scripted = !ua || AUTOMATION_UA.test(ua) || !req.get('accept-language');
      const seen = await counters.increment(`bot:seen:${scope}:${ipTag(req.ip)}`, rule.windowMs);
      if (!scripted && seen <= rule.soft) return next();

      // Busier clients get harder puzzles: +2 bits (4× the work) past 3× the soft limit.
      const difficulty = env.BOT_GUARD_DIFFICULTY + (seen > rule.soft * 3 ? 2 : 0);
      if (await verifyProof(req.get('x-bot-proof'), { scope, ip: req.ip, minDifficulty: difficulty })) {
        return next();
      }
      log.info({ scope, scripted, seen }, 'Bot challenge issued');
      return next(new BotChallengeError(issuePuzzle({ scope, ip: req.ip, difficulty }), difficulty));
    } catch (error) {
      // The guard must never take a form down; the rate limiters still stand behind it.
      log.warn({ err: error, scope }, 'Bot guard failed open');
      return next();
    }
  };
}
