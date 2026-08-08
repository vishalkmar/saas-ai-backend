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

/**
 * @param {AccessTokenClaims} claims
 * @returns {string}
 */
export function signAccessToken(claims) {
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL,
    issuer: ISSUER,
    audience: claims.realm,
  });
}

/**
 * @param {string} token
 * @returns {AccessTokenClaims}
 * @throws {UnauthorizedError} on any invalid, expired or tampered token
 */
export function verifyAccessToken(token) {
  try {
    return /** @type {AccessTokenClaims} */ (
      jwt.verify(token, env.JWT_ACCESS_SECRET, {
        issuer: ISSUER,
        // `audience` is intentionally not pinned here: one verifier serves both
        // realms, and the realm claim is checked by the authorize middleware.
        algorithms: ['HS256'],
      })
    );
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      throw new UnauthorizedError('Your session has expired. Please sign in again.');
    }
    throw new UnauthorizedError('Invalid authentication token.');
  }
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

/** @param {string} sessionId @param {string} [reason] */
export async function revokeSession(sessionId, reason) {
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
  const result = await runAsSystem('revoke all sessions for a subject', () =>
    prisma.session.updateMany({
      where: {
        ...(subjectType === REALM.ADMIN ? { adminStaffId: subjectId } : { tenantUserId: subjectId }),
        revokedAt: null,
        ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
      },
      data: { revokedAt: new Date() },
    }),
  );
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
