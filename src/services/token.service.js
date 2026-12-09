import { hkdfSync } from 'node:crypto';

import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { hashSecret, randomToken, safeEqual } from '../lib/crypto.js';
import { UnauthorizedError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('token');

export const REALM = /** @type {const} */ ({ ADMIN: 'ADMIN_STAFF', TENANT: 'TENANT_USER' });

const ISSUER = 'ai-agent-saas';

/**
 * Access tokens are stateless JWTs; refresh tokens are opaque and stored.
 *
 * ## Why refresh tokens carry their session id
 *
 * A refresh token is `<sessionId>.<secret>`. Only `sha256(pepper + secret)` is
 * stored, so a database leak does not yield usable tokens — but because the id
 * travels in the clear, a *rotated* token can still be traced back to its
 * session. That is what makes reuse detection possible: if the id resolves to a
 * live session whose stored hash no longer matches, the token being presented
 * is an old one that was already exchanged, which means it was captured. The
 * whole session is killed rather than quietly issuing a new pair.
 *
 * Without the id embedded, a stale token would simply hash to nothing, and a
 * theft would look identical to a typo.
 *
 * ## Known trade-off
 *
 * Revoking a session invalidates *refresh*; an access token already issued
 * stays valid until it expires (ACCESS_TOKEN_TTL, 15 minutes by default).
 * Checking session state on every request would mean a database round-trip per
 * API call, which defeats the point of a stateless access token. The short TTL
 * is the mitigation, and it is why the TTL must stay short.
 */

/**
 * @typedef {object} AccessTokenClaims
 * @property {string} sub          subject id (AdminStaff.id or TenantUser.id)
 * @property {string} email        the caller's own address — carried so audit
 *                                 entries can name an actor without a DB read
 *                                 on every request
 * @property {'ADMIN_STAFF'|'TENANT_USER'} realm
 * @property {string} role
 * @property {string} [tenantId]   present for tenant tokens only
 * @property {string} sid          session id, for correlating logs
 * @property {{id: string, email: string}} [imp]  set when an admin is viewing-as
 */

/*
 * ## One key per realm (security phase)
 *
 * Staff and workspace tokens used to share one HMAC key, with the audience left
 * unpinned at verification. Nothing forged across that line today, but the
 * only thing standing between "a workspace token" and "a staff token" was a
 * claim inside a payload signed with the same key. Now each realm has its own
 * key — a separate secret when JWT_ADMIN/TENANT_ACCESS_SECRET is set, else one
 * derived from JWT_ACCESS_SECRET with HKDF under a realm label — and the
 * header's `kid` picks the key *from a fixed table*, never from the token's
 * own say-so. The audience is then pinned to that realm and must equal the
 * realm claim. An `alg: none` or RS/HS-confused token fails `algorithms`.
 */
const KEY_IDS = /** @type {const} */ ({ [REALM.ADMIN]: 'adm-v1', [REALM.TENANT]: 'ten-v1' });
const REALM_BY_KID = Object.fromEntries(Object.entries(KEY_IDS).map(([realm, kid]) => [kid, realm]));

const keyCache = new Map();
/** @param {'ADMIN_STAFF'|'TENANT_USER'} realm */
export function accessKeyFor(realm) {
  if (keyCache.has(realm)) return keyCache.get(realm);
  const explicit = realm === REALM.ADMIN ? env.JWT_ADMIN_ACCESS_SECRET : env.JWT_TENANT_ACCESS_SECRET;
  const key = explicit
    ? Buffer.from(explicit, 'utf8')
    : Buffer.from(hkdfSync('sha256', env.JWT_ACCESS_SECRET, ISSUER, `access-token:${realm}`, 32));
  keyCache.set(realm, key);
  return key;
}

/**
 * A key for one non-access purpose (sign-in challenges, bot proofs), derived
 * so that no token minted for it can ever verify as an access token.
 * @param {string} purpose
 */
export function purposeKey(purpose) {
  const cacheKey = `purpose:${purpose}`;
  if (!keyCache.has(cacheKey)) {
    keyCache.set(cacheKey, Buffer.from(hkdfSync('sha256', env.JWT_ACCESS_SECRET, ISSUER, `purpose:${purpose}`, 32)));
  }
  return keyCache.get(cacheKey);
}

/**
 * @param {AccessTokenClaims} claims
 * @returns {string}
 */
export function signAccessToken(claims) {
  if (!KEY_IDS[claims.realm]) throw new Error(`Unknown realm: ${claims.realm}`);
  return jwt.sign({ ...claims, typ: 'access' }, accessKeyFor(claims.realm), {
    algorithm: 'HS256',
    expiresIn: env.ACCESS_TOKEN_TTL,
    issuer: ISSUER,
    audience: claims.realm,
    keyid: KEY_IDS[claims.realm],
  });
}

/**
 * @param {string} token
 * @returns {AccessTokenClaims}
 * @throws {UnauthorizedError} on any invalid, expired or tampered token
 */
export function verifyAccessToken(token) {
  try {
    // The header is read only to choose which of two fixed keys to try; the
    // signature check below is what decides whether anything in it is true.
    const kid = jwt.decode(token, { complete: true })?.header?.kid;
    const realm = typeof kid === 'string' ? REALM_BY_KID[kid] : undefined;
    if (!realm) throw new Error('unknown key id');

    const claims = /** @type {AccessTokenClaims & {typ?: string}} */ (
      jwt.verify(token, accessKeyFor(realm), {
        issuer: ISSUER,
        audience: realm,
        algorithms: ['HS256'],
        // Belt and braces with `exp`: nothing older than a day is an access token.
        maxAge: '1d',
      })
    );
    if (claims.realm !== realm || claims.typ !== 'access' || typeof claims.sub !== 'string') {
      throw new Error('claims do not match the key');
    }
    return claims;
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      throw new UnauthorizedError('Your session has expired. Please sign in again.');
    }
    throw new UnauthorizedError('Invalid authentication token.');
  }
}

// -----------------------------------------------------------------------------
// Session liveness: a signed-out token stops working now, not in 15 minutes
// -----------------------------------------------------------------------------

/*
 * An access token used to outlive its session: signing out, resetting the
 * password, being disabled or "sign out everywhere" ended refresh, but the
 * last access token kept working until it expired. Now every request with a
 * user token checks that its session row is still live. One primary-key read;
 * a live answer is remembered for a few seconds per instance, and a revoke on
 * this instance forgets it at once, so another instance lags by at most
 * LIVE_CACHE_MS.
 */
const LIVE_CACHE_MS = 5_000;
const liveSessions = new Map();

/** @param {AccessTokenClaims} claims */
export async function assertSessionLive(claims) {
  const sid = claims.sid;
  // An impersonation token has no session row; it is short, read-only and
  // audited (impersonation.service.js), and is checked against its admin.
  if (typeof sid === 'string' && sid.startsWith('impersonation:')) {
    return assertImpersonatorActive(sid.slice('impersonation:'.length));
  }
  if (typeof sid !== 'string' || !UUID_RE.test(sid)) {
    throw new UnauthorizedError('Invalid authentication token.');
  }

  const cached = liveSessions.get(sid);
  if (cached && cached > Date.now()) return;

  const session = await runAsSystem('check the session behind an access token', () =>
    prisma.session.findUnique({
      where: { id: sid },
      select: { revokedAt: true, expiresAt: true, adminStaffId: true, tenantUserId: true },
    }),
  );
  const owner = claims.realm === REALM.ADMIN ? session?.adminStaffId : session?.tenantUserId;
  if (!session || session.revokedAt || session.expiresAt.getTime() < Date.now() || owner !== claims.sub) {
    liveSessions.delete(sid);
    throw new UnauthorizedError('This session has been signed out. Please sign in again.');
  }

  if (liveSessions.size > 50_000) liveSessions.clear();
  liveSessions.set(sid, Date.now() + LIVE_CACHE_MS);
}

async function assertImpersonatorActive(adminId) {
  if (!UUID_RE.test(adminId)) throw new UnauthorizedError('Invalid authentication token.');
  const key = `imp:${adminId}`;
  const cached = liveSessions.get(key);
  if (cached && cached > Date.now()) return;
  const admin = await runAsSystem('check the admin behind an impersonation token', () =>
    prisma.adminStaff.findUnique({ where: { id: adminId }, select: { status: true, deletedAt: true } }),
  );
  if (!admin || admin.deletedAt || admin.status !== 'ACTIVE') {
    throw new UnauthorizedError('This session has been signed out. Please sign in again.');
  }
  liveSessions.set(key, Date.now() + LIVE_CACHE_MS);
}

/** Forget cached liveness, so a revoke on this instance bites on the next request. */
function forgetLive(ids) {
  for (const id of ids) liveSessions.delete(id);
}

// -----------------------------------------------------------------------------
// Refresh tokens
// -----------------------------------------------------------------------------

/**
 * Create a session row and return the refresh token exactly once.
 *
 * @param {object} params
 * @param {'ADMIN_STAFF'|'TENANT_USER'} params.subjectType
 * @param {string} params.subjectId
 * @param {string} [params.ipAddress]
 * @param {string} [params.userAgent]
 * @returns {Promise<{sessionId: string, refreshToken: string, expiresAt: Date}>}
 */
export async function issueRefreshToken({ subjectType, subjectId, ipAddress, userAgent }) {
  const secret = randomToken(32);
  const expiresAt = new Date(Date.now() + parseDuration(env.REFRESH_TOKEN_TTL));

  const session = await runAsSystem('issue refresh token before a tenant scope exists', () =>
    prisma.session.create({
      data: {
        subjectType,
        adminStaffId: subjectType === REALM.ADMIN ? subjectId : null,
        tenantUserId: subjectType === REALM.TENANT ? subjectId : null,
        refreshTokenHash: hashSecret(secret),
        ipAddress: ipAddress ?? null,
        userAgent: userAgent?.slice(0, 512) ?? null,
        lastUsedAt: new Date(),
        expiresAt,
      },
    }),
  );

  return { sessionId: session.id, refreshToken: `${session.id}.${secret}`, expiresAt };
}

/**
 * Exchange a refresh token for a fresh one, rotating in place.
 *
 * @param {string} presented
 * @returns {Promise<{session: import('@prisma/client').Session, refreshToken: string}>}
 */
export async function rotateRefreshToken(presented) {
  const { sessionId, secret } = splitRefreshToken(presented);

  const session = await runAsSystem('refresh happens before a tenant scope exists', () =>
    prisma.session.findUnique({ where: { id: sessionId } }),
  );

  if (!session) throw new UnauthorizedError('Invalid refresh token.');

  if (session.revokedAt) {
    throw new UnauthorizedError('This session has been signed out.');
  }

  if (session.expiresAt.getTime() < Date.now()) {
    throw new UnauthorizedError('Your session has expired. Please sign in again.');
  }

  if (!safeEqual(hashSecret(secret), session.refreshTokenHash)) {
    // The session is live but this token is not its current one — it is a token
    // that was already rotated away. Only a copy could produce that, so treat
    // the whole session as compromised and cut it off.
    await revokeSession(session.id, 'refresh_token_reuse_detected');
    log.error(
      { sessionId: session.id, subjectType: session.subjectType },
      'Refresh token reuse detected — session revoked',
    );
    throw new UnauthorizedError('This session has been signed out for security reasons.');
  }

  const nextSecret = randomToken(32);
  const updated = await runAsSystem('rotate refresh token', () =>
    prisma.session.update({
      where: { id: session.id },
      data: { refreshTokenHash: hashSecret(nextSecret), lastUsedAt: new Date() },
    }),
  );

  return { session: updated, refreshToken: `${updated.id}.${nextSecret}` };
}

/**
 * The live session a refresh token belongs to, or null — only when the secret
 * matches. Used by sign-out, which must not end a session it was merely told
 * the id of.
 * @param {string} presented
 */
export async function sessionOfRefreshToken(presented) {
  try {
    const { sessionId, secret } = splitRefreshToken(presented);
    const session = await runAsSystem('find the session of a refresh token', () =>
      prisma.session.findUnique({ where: { id: sessionId }, select: { id: true, refreshTokenHash: true, revokedAt: true } }),
    );
    if (!session || session.revokedAt || !safeEqual(hashSecret(secret), session.refreshTokenHash)) return null;
    return session.id;
  } catch {
    return null;
  }
}

/** @param {string} sessionId @param {string} [reason] */
export async function revokeSession(sessionId, reason) {
  forgetLive([sessionId]);
  await runAsSystem(reason ?? 'revoke session', () =>
    prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
}

/**
 * Sign out everywhere. Used on password change and on reuse detection.
 * @param {'ADMIN_STAFF'|'TENANT_USER'} subjectType
 * @param {string} subjectId
 * @param {string} [exceptSessionId] keep the current device signed in
 */
export async function revokeAllSessions(subjectType, subjectId, exceptSessionId) {
  const where = {
    ...(subjectType === REALM.ADMIN ? { adminStaffId: subjectId } : { tenantUserId: subjectId }),
    revokedAt: null,
    ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
  };
  const result = await runAsSystem('revoke all sessions for a subject', async () => {
    const live = await prisma.session.findMany({ where, select: { id: true } });
    forgetLive(live.map((row) => row.id));
    return prisma.session.updateMany({ where, data: { revokedAt: new Date() } });
  });
  return result.count;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function splitRefreshToken(token) {
  const separator = token?.indexOf?.('.') ?? -1;
  if (separator <= 0) throw new UnauthorizedError('Invalid refresh token.');

  const sessionId = token.slice(0, separator);
  // Checked here rather than left to Postgres: a non-UUID would make Prisma
  // throw a driver error, which surfaces as a 500 and tells an attacker their
  // input reached the database. A malformed token is simply unauthorised.
  if (!UUID_RE.test(sessionId)) throw new UnauthorizedError('Invalid refresh token.');

  return { sessionId, secret: token.slice(separator + 1) };
}

/**
 * Parse `15m` / `30d` / `12h` / `900s` into milliseconds.
 * jsonwebtoken accepts these strings directly; the Session row needs a real
 * Date, so the same string has to be understood here too.
 * @param {string} value
 */
export function parseDuration(value) {
  const match = /^(\d+)\s*(ms|s|m|h|d)$/.exec(String(value).trim());
  if (!match) throw new Error(`Unsupported duration: ${value}`);

  const amount = Number(match[1]);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  return amount * unit;
}
