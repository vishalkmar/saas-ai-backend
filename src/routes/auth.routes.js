import { Router } from 'express';

import { env, isProduction } from '../config/env.js';
import { adminAccessOf, tenantAccessOf } from '../middleware/authorize.middleware.js';
import { asyncHandler } from '../lib/async-handler.js';
import { UnauthorizedError } from '../lib/errors.js';
import { identify, requireAuth } from '../middleware/authenticate.middleware.js';
import { authLimiter, passwordResetLimiter } from '../middleware/rate-limit.middleware.js';
import { requireTrustedOrigin } from '../middleware/transport-security.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  adminLoginSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  refreshSchema,
  resetPasswordSchema,
  secondFactorLoginSchema,
  sessionIdParam,
  tenantLoginSchema,
  twoFactorCodeSchema,
  twoFactorDisableSchema,
  twoFactorPasswordSchema,
} from '../schemas/auth.schemas.js';
import {
  changeOwnPassword,
  loginAdmin,
  loginAdminSecondFactor,
  loginTenant,
  logout,
  logoutEverywhere,
  refresh,
} from '../services/auth.service.js';
import { confirmPasswordReset, requestPasswordReset } from '../services/password-reset.service.js';
import { listSessions, revokeOwnSession } from '../services/session.service.js';
import {
  beginSetup,
  confirmSetup,
  disableOwn,
  getTwoFactor,
  regenerateRecoveryCodes,
} from '../services/two-factor.service.js';
import { REALM, parseDuration } from '../services/token.service.js';

const router = Router();

const REFRESH_COOKIE = 'refresh_token';

/**
 * The refresh token is delivered as an **httpOnly cookie**, not in the JSON
 * body, so a cross-site script cannot read it. The short-lived access token
 * does go in the body: it has to be attached as an `Authorization` header by
 * the SPA, and a 15-minute token in memory is a far smaller prize than a
 * 30-day one in `localStorage`.
 *
 * `sameSite: 'lax'` is enough here — the cookie is only ever sent to
 * `/v1/auth/refresh` and `/v1/auth/logout`, both POST, and a cross-site POST
 * does not carry a lax cookie.
 */
function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/v1/auth',
    maxAge: parseDuration(env.REFRESH_TOKEN_TTL),
  });
}

function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE, { path: '/v1/auth' });
}

const clientMeta = (req) => ({ ip: req.ip, userAgent: req.get('user-agent') });

// -----------------------------------------------------------------------------
// Login
// -----------------------------------------------------------------------------

router.post(
  '/admin/login',
  authLimiter,
  validate({ body: adminLoginSchema }),
  asyncHandler(async (req, res) => {
    const result = await loginAdmin({ ...req.body, ...clientMeta(req) });
    // Two-step sign-in on: the password earned a challenge, not a session.
    if (result.requiresTwoFactor) {
      return res.json({ requiresTwoFactor: true, challenge: result.challenge });
    }
    return sendAdminSession(res, result);
  }),
);

/** The second step of an admin sign-in (Phase 40.4). */
router.post(
  '/admin/login/2fa',
  authLimiter,
  validate({ body: secondFactorLoginSchema }),
  asyncHandler(async (req, res) => {
    const result = await loginAdminSecondFactor({ ...req.body, ...clientMeta(req) });
    sendAdminSession(res, result);
  }),
);

function sendAdminSession(res, result) {
  setRefreshCookie(res, result.refreshToken);
  res.json({
    accessToken: result.accessToken,
    expiresIn: Math.floor(parseDuration(env.ACCESS_TOKEN_TTL) / 1000),
    user: result.user,
    realm: REALM.ADMIN,
  });
}

router.post(
  '/login',
  authLimiter,
  validate({ body: tenantLoginSchema }),
  asyncHandler(async (req, res) => {
    const result = await loginTenant({ ...req.body, ...clientMeta(req) });

    // One address can belong to several workspaces; the client re-submits with
    // a tenantSlug. Nothing about the password is revealed at this point.
    //
    // This is a 200, not a 3xx: it is a successful answer to "can I sign in?"
    // that happens to need one more input, and every HTTP client treats a
    // non-2xx as a failure to be thrown rather than a payload to read.
    if (result.requiresTenantSelection) {
      return res.json({
        requiresTenantSelection: true,
        tenants: result.tenants,
      });
    }

    setRefreshCookie(res, result.refreshToken);
    return res.json({
      accessToken: result.accessToken,
      expiresIn: Math.floor(parseDuration(env.ACCESS_TOKEN_TTL) / 1000),
      user: result.user,
      tenant: result.tenant,
      realm: REALM.TENANT,
    });
  }),
);

// -----------------------------------------------------------------------------
// Refresh / logout
// -----------------------------------------------------------------------------

router.post(
  '/refresh',
  authLimiter,
  requireTrustedOrigin(REFRESH_COOKIE),
  validate({ body: refreshSchema }),
  asyncHandler(async (req, res) => {
    // Cookie first; the body is the fallback for non-browser clients.
    const presented = req.cookies?.[REFRESH_COOKIE] ?? req.body?.refreshToken;
    if (!presented) throw new UnauthorizedError('No refresh token was provided.');

    try {
      const result = await refresh(presented);
      setRefreshCookie(res, result.refreshToken);

      res.json({
        accessToken: result.accessToken,
        expiresIn: Math.floor(parseDuration(env.ACCESS_TOKEN_TTL) / 1000),
        user: result.user,
        ...(result.tenant ? { tenant: result.tenant } : {}),
      });
    } catch (error) {
      // A refresh that fails is a session that is over — leaving the cookie in
      // place would have the client retry forever.
      clearRefreshCookie(res);
      throw error;
    }
  }),
);

router.post(
  '/logout',
  requireTrustedOrigin(REFRESH_COOKIE),
  validate({ body: noBody }),
  identify,
  asyncHandler(async (req, res) => {
    if (req.auth?.kind === 'user' && req.auth.sessionId) {
      await logout(req.auth.sessionId);
    }
    clearRefreshCookie(res);
    // Always 204, even without a valid token: "log me out" should never fail.
    res.status(204).end();
  }),
);

router.post(
  '/logout-all',
  requireTrustedOrigin(REFRESH_COOKIE),
  validate({ body: noBody }),
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.auth.kind !== 'user') throw new UnauthorizedError('Authentication is required.');

    const count = await logoutEverywhere(req.auth.realm, req.auth.userId);
    clearRefreshCookie(res);
    res.json({ revokedSessions: count });
  }),
);

// -----------------------------------------------------------------------------
// Password reset
// -----------------------------------------------------------------------------

router.post(
  '/forgot-password',
  passwordResetLimiter,
  validate({ body: forgotPasswordSchema }),
  asyncHandler(async (req, res) => {
    await requestPasswordReset({ email: req.body.email, realm: REALM.TENANT });
    // Deliberately identical whether or not the address exists.
    res.json({ message: 'If that address has an account, a reset link is on its way.' });
  }),
);

router.post(
  '/admin/forgot-password',
  passwordResetLimiter,
  validate({ body: forgotPasswordSchema }),
  asyncHandler(async (req, res) => {
    await requestPasswordReset({ email: req.body.email, realm: REALM.ADMIN });
    res.json({ message: 'If that address has an account, a reset link is on its way.' });
  }),
);

router.post(
  '/reset-password',
  passwordResetLimiter,
  validate({ body: resetPasswordSchema }),
  asyncHandler(async (req, res) => {
    await confirmPasswordReset(req.body);
    clearRefreshCookie(res);
    res.json({ message: 'Your password has been changed. Please sign in.' });
  }),
);

/**
 * Change your own password (Phase 40.3), knowing the current one. Replaces a
 * temporary password; signs out every other session.
 */
router.post(
  '/password',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: changePasswordSchema }),
  asyncHandler(async (req, res) => {
    if (req.auth.kind !== 'user' || req.auth.impersonator) {
      throw new UnauthorizedError('Only the account holder can change their password.');
    }
    const result = await changeOwnPassword({
      realm: req.auth.realm,
      userId: req.auth.userId,
      sessionId: req.auth.sessionId,
      ...req.body,
    });
    res.json({ data: result });
  }),
);

// -----------------------------------------------------------------------------
// Two-step sign-in, for the signed-in member of staff (Phase 40.4)
// -----------------------------------------------------------------------------

/** Staff only, and never while viewing a workspace as someone else. */
function ownAdminAccount(req) {
  if (req.auth.kind !== 'user' || req.auth.realm !== REALM.ADMIN || req.auth.impersonator) {
    throw new UnauthorizedError('Two-step sign-in is for staff accounts.');
  }
  return req.auth.userId;
}

router.get(
  '/2fa',
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ data: await getTwoFactor(ownAdminAccount(req)) });
  }),
);

router.post(
  '/2fa/setup',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorPasswordSchema }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await beginSetup(ownAdminAccount(req), req.body) });
  }),
);

router.post(
  '/2fa/enable',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorCodeSchema }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await confirmSetup(ownAdminAccount(req), req.body) });
  }),
);

router.post(
  '/2fa/disable',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorDisableSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await disableOwn(ownAdminAccount(req), req.body) });
  }),
);

router.post(
  '/2fa/recovery-codes',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorCodeSchema }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await regenerateRecoveryCodes(ownAdminAccount(req), req.body) });
  }),
);

// -----------------------------------------------------------------------------
// Who am I / sessions
// -----------------------------------------------------------------------------

router.get(
  '/me',
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.auth.kind === 'api_key') {
      return res.json({
        kind: 'api_key',
        apiKeyId: req.auth.apiKeyId,
        tenantId: req.auth.tenantId,
        scopes: req.auth.scopes,
      });
    }

    return res.json({
      kind: 'user',
      realm: req.auth.realm,
      userId: req.auth.userId,
      role: req.auth.role,
      tenantId: req.auth.tenantId,
      sessionId: req.auth.sessionId,
      // The UI needs this to show the "you are viewing as…" banner and to
      // disable the controls that `blockDuringImpersonation` would reject.
      impersonatedBy: req.auth.impersonator ?? null,
      // What the console may show (Phase 40.1). Fresh, not from the token.
      ...(req.auth.realm === 'ADMIN_STAFF' ? await adminFacts(req) : {}),
      // A workspace member's permissions (Phase 40.5), fresh as well.
      ...(req.auth.realm === 'TENANT_USER' ? await memberMeFacts(req) : {}),
    });
  }),
);

async function memberMeFacts(req) {
  const access = await tenantAccessOf(req, { allowPasswordChange: true });
  return {
    permissions: [...access.permissions].sort(),
    mustChangePassword: Boolean(access.mustChangePassword) && !req.auth.impersonator,
  };
}

async function adminFacts(req) {
  const access = await adminAccessOf(req, { allowPasswordChange: true });
  return {
    permissions: [...access.permissions].sort(),
    mustChangePassword: Boolean(access.mustChangePassword),
  };
}

router.get(
  '/sessions',
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.auth.kind !== 'user') throw new UnauthorizedError('Authentication is required.');
    res.json({ data: await listSessions(req.auth.realm, req.auth.userId, req.auth.sessionId) });
  }),
);

router.delete(
  '/sessions/:id',
  identify,
  requireAuth,
  validate({ params: sessionIdParam }),
  asyncHandler(async (req, res) => {
    if (req.auth.kind !== 'user') throw new UnauthorizedError('Authentication is required.');
    await revokeOwnSession(req.auth.realm, req.auth.userId, req.params.id);
    res.status(204).end();
  }),
);

export default router;
