import { Router } from 'express';

import { env, isProduction } from '../config/env.js';
import { adminAccessOf, tenantAccessOf } from '../middleware/authorize.middleware.js';
import { asyncHandler } from '../lib/async-handler.js';
import { UnauthorizedError } from '../lib/errors.js';
import { identify, requireAuth } from '../middleware/authenticate.middleware.js';
import { authIpLimiter, authLimiter, passwordResetLimiter, refreshIpLimiter, refreshLimiter, signupLimiter } from '../middleware/rate-limit.middleware.js';
import { requireTrustedOrigin } from '../middleware/transport-security.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  adminLoginSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  refreshSchema,
  resetPasswordSchema,
  challengeResendSchema,
  secondFactorLoginSchema,
  sessionIdParam,
  stepUpCodeSchema,
  tenantLoginSchema,
  twoFactorCodeSchema,
  twoFactorDisableSchema,
  twoFactorEmailMethodSchema,
  twoFactorPasswordSchema,
  twoFactorRecoverySchema,
} from '../schemas/auth.schemas.js';
import {
  changeOwnPassword,
  loginAdmin,
  loginAdminSecondFactor,
  loginTenant,
  loginTenantSecondFactor,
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
  resendChallengeCode,
  sendStepUpCode,
  setEmailMethod,
} from '../services/two-factor.service.js';
import { REALM, parseDuration, sessionOfRefreshToken } from '../services/token.service.js';
import { botGuard } from '../middleware/bot-guard.middleware.js';
import { signupResendSchema, signupSchema, signupVerifySchema } from '../schemas/auth.schemas.js';
import { resendSignupCode, startSignup, verifySignup } from '../services/signup.service.js';

const router = Router();

const REFRESH_COOKIE = 'refresh_token';

/**
 * The refresh token is delivered as an **httpOnly cookie**, not in the JSON
 * body, so a cross-site script cannot read it. The short-lived access token
 * does go in the body: it has to be attached as an `Authorization` header by
 * the SPA, and a 15-minute token in memory is a far smaller prize than a
 * 30-day one in `localStorage`.
 *
 * `sameSite: 'strict'` (security phase; was `lax`): the web app calls the API
 * on its own origin (`/v1` is proxied), so the cookie is always first-party and
 * no cross-site navigation or form ever needs to carry it. `requireTrustedOrigin`
 * is the second lock on the same door.
 */
function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    path: '/v1/auth',
    maxAge: parseDuration(env.REFRESH_TOKEN_TTL),
  });
}

function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE, { path: '/v1/auth', httpOnly: true, secure: isProduction, sameSite: 'strict' });
}

/** The second step's answer: never the code, only where it went and when to ask again. */
function challengeBody(result) {
  return {
    requiresTwoFactor: true,
    challenge: result.challenge,
    method: result.method,
    ...(result.sentTo ? { sentTo: result.sentTo, retryAfterSeconds: result.retryAfterSeconds } : {}),
  };
}

const clientMeta = (req) => ({ ip: req.ip, userAgent: req.get('user-agent') });

// -----------------------------------------------------------------------------
// Login
// -----------------------------------------------------------------------------

router.post(
  '/admin/login',
  botGuard('login'),
  authIpLimiter,
  authLimiter,
  validate({ body: adminLoginSchema }),
  asyncHandler(async (req, res) => {
    const result = await loginAdmin({ ...req.body, ...clientMeta(req) });
    // Two-step sign-in: the password earned a challenge, not a session.
    if (result.requiresTwoFactor) return res.json(challengeBody(result));
    return sendAdminSession(res, result);
  }),
);

/** The second step of an admin sign-in (Phase 40.4). */
router.post(
  '/admin/login/2fa',
  authIpLimiter,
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
  botGuard('login'),
  authIpLimiter,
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
    if (result.requiresTwoFactor) return res.json(challengeBody(result));
    return sendTenantSession(res, result);
  }),
);

/**
 * Phase 48.7: website sign-up on the Free plan. The answer never says whether
 * the email already has a workspace; the inbox does.
 */
router.post(
  '/signup',
  botGuard('signup'),
  signupLimiter,
  validate({ body: signupSchema }),
  asyncHandler(async (req, res) => {
    res.status(202).json({ data: await startSignup(req.body, clientMeta(req)) });
  }),
);

router.post(
  '/signup/resend',
  botGuard('signup'),
  authIpLimiter,
  validate({ body: signupResendSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resendSignupCode(req.body.signupId) });
  }),
);

router.post(
  '/signup/verify',
  authIpLimiter,
  authLimiter,
  validate({ body: signupVerifySchema }),
  asyncHandler(async (req, res) => {
    return sendTenantSession(res, await verifySignup(req.body, clientMeta(req)), 201);
  }),
);

/** The second step of a workspace sign-in (security phase). */
router.post(
  '/login/2fa',
  authIpLimiter,
  authLimiter,
  validate({ body: secondFactorLoginSchema }),
  asyncHandler(async (req, res) => {
    sendTenantSession(res, await loginTenantSecondFactor({ ...req.body, ...clientMeta(req) }));
  }),
);

/** Another emailed code for a sign-in in progress (either portal). */
router.post(
  '/login/2fa/resend',
  botGuard('login'),
  authIpLimiter,
  authLimiter,
  validate({ body: challengeResendSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resendChallengeCode(req.body.challenge) });
  }),
);

function sendTenantSession(res, result, status = 200) {
  setRefreshCookie(res, result.refreshToken);
  res.status(status).json({
    accessToken: result.accessToken,
    expiresIn: Math.floor(parseDuration(env.ACCESS_TOKEN_TTL) / 1000),
    user: result.user,
    tenant: result.tenant,
    realm: REALM.TENANT,
  });
}

// -----------------------------------------------------------------------------
// Refresh / logout
// -----------------------------------------------------------------------------

router.post(
  '/refresh',
  refreshIpLimiter,
  refreshLimiter,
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
  // Not `identify`: an expired access token must not stop a sign-out.
  asyncHandler(async (req, res) => {
    const ended = new Set();
    try {
      await new Promise((resolve, reject) => identify(req, res, (error) => (error ? reject(error) : resolve())));
      if (req.auth?.kind === 'user' && req.auth.sessionId && !req.auth.impersonator) ended.add(req.auth.sessionId);
    } catch {
      /* an expired or revoked token still gets signed out below */
    }
    /*
     * Security phase: the refresh cookie's session ends too. Before, signing
     * out with an expired access token cleared the cookie in this browser but
     * left the session alive on the server — a copied refresh token kept
     * working for 30 days.
     */
    const presented = req.cookies?.[REFRESH_COOKIE];
    if (presented) {
      // Only when the secret matches: a session id alone must not sign anybody out.
      const sessionId = await sessionOfRefreshToken(presented);
      if (sessionId) ended.add(sessionId);
    }
    for (const sessionId of ended) await logout(sessionId);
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
  botGuard('reset'),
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
  botGuard('reset'),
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
// Two-step sign-in on your own account, either portal (Phase 40.4 + security)
// -----------------------------------------------------------------------------

/** The signed-in person themselves — never an API key, never while viewing as someone. */
function ownAccount(req) {
  if (req.auth.kind !== 'user' || req.auth.impersonator) {
    throw new UnauthorizedError('Only the account holder can change two-step sign-in.');
  }
  return { realm: req.auth.realm, id: req.auth.userId, sessionId: req.auth.sessionId };
}

router.get(
  '/2fa',
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    const { realm, id } = ownAccount(req);
    res.json({ data: await getTwoFactor(realm, id) });
  }),
);

/** A code to the account's own address, before any change below. Never in the response. */
router.post(
  '/2fa/email-code',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: stepUpCodeSchema }),
  asyncHandler(async (req, res) => {
    const { realm, id, sessionId } = ownAccount(req);
    res.json({ data: await sendStepUpCode(realm, id, req.body.purpose, sessionId) });
  }),
);

router.post(
  '/2fa/setup',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorPasswordSchema }),
  asyncHandler(async (req, res) => {
    const { realm, id, sessionId } = ownAccount(req);
    res.set('Cache-Control', 'no-store');
    res.json({ data: await beginSetup(realm, id, { ...req.body, sessionId }) });
  }),
);

router.post(
  '/2fa/enable',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorCodeSchema }),
  asyncHandler(async (req, res) => {
    const { realm, id } = ownAccount(req);
    res.set('Cache-Control', 'no-store');
    res.json({ data: await confirmSetup(realm, id, req.body) });
  }),
);

router.post(
  '/2fa/disable',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorDisableSchema }),
  asyncHandler(async (req, res) => {
    const { realm, id, sessionId } = ownAccount(req);
    res.json({ data: await disableOwn(realm, id, { ...req.body, sessionId }) });
  }),
);

router.post(
  '/2fa/recovery-codes',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorRecoverySchema }),
  asyncHandler(async (req, res) => {
    const { realm, id, sessionId } = ownAccount(req);
    res.set('Cache-Control', 'no-store');
    res.json({ data: await regenerateRecoveryCodes(realm, id, { ...req.body, sessionId }) });
  }),
);

/** Workspace people: emailed codes at sign-in on or off (password + emailed code). */
router.post(
  '/2fa/email',
  identify,
  requireAuth,
  authLimiter,
  validate({ body: twoFactorEmailMethodSchema }),
  asyncHandler(async (req, res) => {
    const { realm, id, sessionId } = ownAccount(req);
    res.json({ data: await setEmailMethod(realm, id, { ...req.body, sessionId }) });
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
