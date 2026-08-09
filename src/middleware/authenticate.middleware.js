import { asyncHandler } from '../lib/async-handler.js';
import { UnauthorizedError } from '../lib/errors.js';
import { setContext } from '../lib/request-context.js';
import { assertOriginAllowed, authenticateApiKey } from '../services/api-key.service.js';
import { REALM, verifyAccessToken } from '../services/token.service.js';

/**
 * Resolve who is calling, and put them in the request context.
 *
 * This is the **only** place `context.tenantId` is ever set. Everything
 * downstream — the tenant isolation layer, audit logging, rate limiting —
 * trusts that value, so nothing else may write it.
 *
 * Two credential types are accepted:
 *
 *   Authorization: Bearer <jwt>        a signed-in human, admin or tenant
 *   Authorization: Bearer sk_live_…    a server-to-server API key
 *   X-API-Key: pk_web_…                a browser widget key
 *
 * Both arrive on `Authorization` in practice, so the value is inspected rather
 * than the header name: an API key never has the two dots of a JWT.
 */

function extractCredential(req) {
  const header = req.get('authorization');
  if (header?.startsWith('Bearer ')) return header.slice(7).trim();
  if (header?.startsWith('bearer ')) return header.slice(7).trim();

  const apiKeyHeader = req.get('x-api-key');
  if (apiKeyHeader) return apiKeyHeader.trim();

  return null;
}

const looksLikeJwt = (value) => value.split('.').length === 3 && !value.startsWith('sk_');

/**
 * Populate the context if a credential is present; do not reject if it is not.
 * Mount this broadly, then use `requireAuth` on the routes that need identity.
 */
export const identify = asyncHandler(async (req, _res, next) => {
  const credential = extractCredential(req);
  if (!credential) return next();

  if (looksLikeJwt(credential)) {
    const claims = verifyAccessToken(credential);

    req.auth = {
      kind: 'user',
      realm: claims.realm,
      userId: claims.sub,
      email: claims.email ?? null,
      role: claims.role,
      tenantId: claims.tenantId ?? null,
      sessionId: claims.sid,
      impersonator: claims.imp ?? null,
    };

    setContext({
      actorType: claims.realm,
      actorId: claims.sub,
      actorEmail: claims.email ?? null,
      role: claims.role,
      // Admin tokens carry no tenant, so admin routes stay unscoped and must
      // reach tenant data through runAsSystem behind a role check.
      tenantId: claims.tenantId ?? null,
      impersonating: Boolean(claims.imp),
    });

    return next();
  }

  const apiKey = await authenticateApiKey(credential);
  if (!apiKey) throw new UnauthorizedError('Invalid API key.');

  assertOriginAllowed(apiKey, req.get('origin'));

  req.auth = {
    kind: 'api_key',
    realm: 'API_KEY',
    apiKey,
    apiKeyId: apiKey.id,
    tenantId: apiKey.tenantId,
    scopes: apiKey.scopes,
  };

  setContext({ actorType: 'API_KEY', actorId: apiKey.id, tenantId: apiKey.tenantId });

  return next();
});

/** Reject anything without a resolved identity. */
export function requireAuth(req, _res, next) {
  if (!req.auth) return next(new UnauthorizedError('Authentication is required.'));
  return next();
}

/** Reject anything that is not a signed-in human in the given realm. */
export function requireRealm(realm) {
  return (req, _res, next) => {
    if (!req.auth) return next(new UnauthorizedError('Authentication is required.'));
    if (req.auth.kind !== 'user' || req.auth.realm !== realm) {
      // Deliberately 401, not 403: telling an API key that this is a
      // "staff-only" route confirms the route exists and what it is for.
      return next(new UnauthorizedError('Authentication is required.'));
    }
    return next();
  };
}

export const requireAdmin = requireRealm(REALM.ADMIN);
export const requireTenantUser = requireRealm(REALM.TENANT);

/**
 * A signed-in human of **either** realm — but still a human.
 *
 * Used by routes that are about the caller themselves rather than about a
 * realm's data: their own notifications, their own preferences. An API key is
 * rejected because a key is not a person and has no inbox.
 */
export function requireAnyUser(req, _res, next) {
  if (!req.auth) return next(new UnauthorizedError('Authentication is required.'));
  if (req.auth.kind !== 'user') {
    return next(new UnauthorizedError('Authentication is required.'));
  }
  return next();
}
