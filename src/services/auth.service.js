import { env } from '../config/env.js';
import * as counters from '../lib/counter-store.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import {
  REALM,
  issueRefreshToken,
  revokeAllSessions,
  revokeSession,
  rotateRefreshToken,
  signAccessToken,
} from './token.service.js';

const log = createLogger('auth');

/**
 * Login, refresh and logout for both realms.
 *
 * Admin staff and tenant users are separate tables and separate token
 * audiences. There is one code path here, parameterised by realm, because the
 * *rules* are identical — what differs is which table is read and what the
 * token carries. Two hand-written copies would drift, and a drift in auth is a
 * vulnerability.
 */

const LOCKOUT_WINDOW_MS = () => env.LOGIN_LOCKOUT_MIN * 60_000;
const attemptKey = (realm, email) => `login:${realm}:${email.toLowerCase()}`;

/**
 * Both realms' login paths funnel every failure through this one error.
 *
 * "No such account" and "wrong password" must be indistinguishable, or the
 * login form becomes a way to enumerate who has an account — which for this
 * product also reveals which companies are customers.
 */
function invalidCredentials() {
  return new UnauthorizedError('Email or password is incorrect.');
}

/**
 * @param {'ADMIN_STAFF'|'TENANT_USER'} realm
 * @param {string} email
 */
async function assertNotLockedOut(realm, email) {
  const key = attemptKey(realm, email);
  const attempts = await counters.peek(key);
  if (attempts >= env.LOGIN_MAX_ATTEMPTS) {
    const retryAfter = await counters.ttlSeconds(key);
    throw new UnauthorizedError(
      `Too many failed sign-in attempts. Try again in ${Math.ceil(retryAfter / 60) || 1} minute(s).`,
    );
  }
}

/** @param {'ADMIN_STAFF'|'TENANT_USER'} realm @param {string} email */
async function noteFailedAttempt(realm, email) {
  const count = await counters.increment(attemptKey(realm, email), LOCKOUT_WINDOW_MS());
  if (count >= env.LOGIN_MAX_ATTEMPTS) {
    log.warn({ realm, email }, 'Account locked after repeated failed sign-in attempts');
    await recordAudit({
      action: 'auth.login.locked_out',
      entityType: realm === REALM.ADMIN ? 'AdminStaff' : 'TenantUser',
      reason: `${count} failed attempts`,
      actor: { type: realm, email },
    });
  }
}

/**
 * Rehash on successful login when the stored hash is in an older format.
 * Doing it here — with the plaintext in hand and the user already verified — is
 * the only moment an upgrade is possible without asking them to reset.
 */
async function upgradeHashIfNeeded(realm, userId, password, needsRehash) {
  if (!needsRehash) return;
  try {
    const passwordHash = await hashPassword(password);
    await runAsSystem('upgrade legacy password hash', () =>
      realm === REALM.ADMIN
        ? prisma.adminStaff.update({ where: { id: userId }, data: { passwordHash } })
        : prisma.tenantUser.update({ where: { id: userId }, data: { passwordHash } }),
    );
    log.info({ realm, userId }, 'Upgraded legacy password hash to argon2id');
  } catch (error) {
    // The user is already authenticated; a failed upgrade must not block them.
    log.warn({ err: error, userId }, 'Password hash upgrade failed');
  }
}

// -----------------------------------------------------------------------------
// Admin realm
// -----------------------------------------------------------------------------

/**
 * @param {{email: string, password: string, ip?: string, userAgent?: string}} params
 */
export async function loginAdmin({ email, password, ip, userAgent }) {
  await assertNotLockedOut(REALM.ADMIN, email);

  const staff = await runAsSystem('admin login precedes any tenant scope', () =>
    prisma.adminStaff.findUnique({ where: { email } }),
  );

  const result = await verifyPassword(staff?.passwordHash ?? '', password);

  if (!staff || !result.valid || staff.deletedAt) {
    await noteFailedAttempt(REALM.ADMIN, email);
    await recordAudit({
      action: 'auth.login.failed',
      entityType: 'AdminStaff',
      entityId: staff?.id,
      reason: staff ? 'bad_password' : 'unknown_email',
      actor: { type: REALM.ADMIN, email },
    });
    throw invalidCredentials();
  }

  if (staff.status !== 'ACTIVE') {
    await recordAudit({
      action: 'auth.login.rejected',
      entityType: 'AdminStaff',
      entityId: staff.id,
      reason: `status=${staff.status}`,
      actor: { type: REALM.ADMIN, id: staff.id, email: staff.email },
    });
    throw new ForbiddenError('This account is not active. Contact a Super Admin.');
  }

  await counters.reset(attemptKey(REALM.ADMIN, email));
  await upgradeHashIfNeeded(REALM.ADMIN, staff.id, password, result.needsRehash);

  const { sessionId, refreshToken, expiresAt } = await issueRefreshToken({
    subjectType: REALM.ADMIN,
    subjectId: staff.id,
    ipAddress: ip,
    userAgent,
  });

  await runAsSystem('stamp last login', () =>
    prisma.adminStaff.update({ where: { id: staff.id }, data: { lastLoginAt: new Date() } }),
  );

  await recordAudit({
    action: 'auth.login.succeeded',
    entityType: 'AdminStaff',
    entityId: staff.id,
    actor: { type: REALM.ADMIN, id: staff.id, email: staff.email },
  });

  return {
    accessToken: signAccessToken({
      sub: staff.id,
      email: staff.email,
      realm: REALM.ADMIN,
      role: staff.role,
      sid: sessionId,
    }),
    refreshToken,
    refreshTokenExpiresAt: expiresAt,
    user: presentAdmin(staff),
  };
}

// -----------------------------------------------------------------------------
// Tenant realm
// -----------------------------------------------------------------------------

/**
 * @param {{email: string, password: string, tenantSlug?: string, ip?: string, userAgent?: string}} params
 */
export async function loginTenant({ email, password, tenantSlug, ip, userAgent }) {
  await assertNotLockedOut(REALM.TENANT, email);

  // A person may legitimately belong to more than one tenant with the same
  // address, so the lookup is (email) and then, if ambiguous, (email, tenant).
  const candidates = await runAsSystem('tenant login precedes the tenant scope', () =>
    prisma.tenantUser.findMany({
      where: { email, deletedAt: null, ...(tenantSlug ? { tenant: { slug: tenantSlug } } : {}) },
      include: { tenant: true },
    }),
  );

  if (candidates.length > 1 && !tenantSlug) {
    // Do not guess. Ask which workspace — without revealing anything about the
    // password, which has not been checked yet.
    return {
      requiresTenantSelection: true,
      tenants: candidates.map((u) => ({ slug: u.tenant.slug, name: u.tenant.name })),
    };
  }

  const user = candidates[0];
  const result = await verifyPassword(user?.passwordHash ?? '', password);

  if (!user || !result.valid) {
    await noteFailedAttempt(REALM.TENANT, email);
    await recordAudit({
      action: 'auth.login.failed',
      entityType: 'TenantUser',
      entityId: user?.id,
      tenantId: user?.tenantId,
      reason: user ? 'bad_password' : 'unknown_email',
      actor: { type: REALM.TENANT, email },
    });
    throw invalidCredentials();
  }

  assertTenantUsable(user);

  await counters.reset(attemptKey(REALM.TENANT, email));
  await upgradeHashIfNeeded(REALM.TENANT, user.id, password, result.needsRehash);

  const { sessionId, refreshToken, expiresAt } = await issueRefreshToken({
    subjectType: REALM.TENANT,
    subjectId: user.id,
    ipAddress: ip,
    userAgent,
  });

  await runAsSystem('stamp last login', () =>
    prisma.tenantUser.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } }),
  );

  await recordAudit({
    action: 'auth.login.succeeded',
    entityType: 'TenantUser',
    entityId: user.id,
    tenantId: user.tenantId,
    actor: { type: REALM.TENANT, id: user.id, email: user.email },
  });

  return {
    accessToken: signAccessToken({
      sub: user.id,
      email: user.email,
      realm: REALM.TENANT,
      role: user.role,
      tenantId: user.tenantId,
      sid: sessionId,
    }),
    refreshToken,
    refreshTokenExpiresAt: expiresAt,
    user: presentTenantUser(user),
    tenant: { id: user.tenant.id, slug: user.tenant.slug, name: user.tenant.name },
  };
}

/**
 * A tenant user's access depends on their own status *and* their company's.
 * Suspending a tenant must lock out its whole team immediately — otherwise a
 * non-paying customer keeps working until every individual is disabled by hand.
 */
function assertTenantUsable(user) {
  if (user.status === 'INVITED') {
    throw new ForbiddenError('Finish setting up your account using the invitation link we emailed you.');
  }
  if (user.status !== 'ACTIVE') {
    throw new ForbiddenError('This account has been disabled. Contact your workspace owner.');
  }

  const tenant = user.tenant;
  if (tenant.deletedAt || tenant.status === 'CHURNED') {
    throw new ForbiddenError('This workspace is no longer active.');
  }
  if (tenant.status === 'SUSPENDED') {
    throw new ForbiddenError('This workspace is suspended. Please contact support.');
  }
  if (tenant.status === 'PENDING') {
    throw new ForbiddenError('This workspace has not been activated yet.');
  }
}

// -----------------------------------------------------------------------------
// Refresh / logout
// -----------------------------------------------------------------------------

/** @param {string} presentedToken */
export async function refresh(presentedToken) {
  const { session, refreshToken } = await rotateRefreshToken(presentedToken);

  if (session.subjectType === REALM.ADMIN) {
    const staff = await runAsSystem('reload subject on refresh', () =>
      prisma.adminStaff.findUnique({ where: { id: session.adminStaffId } }),
    );
    // Re-checked on every refresh, not just at login: a staff member disabled
    // ten minutes ago must not keep renewing a session for another 30 days.
    if (!staff || staff.status !== 'ACTIVE' || staff.deletedAt) {
      await revokeSession(session.id, 'subject no longer active');
      throw new UnauthorizedError('This account is no longer active.');
    }

    return {
      accessToken: signAccessToken({
        sub: staff.id,
        email: staff.email,
        realm: REALM.ADMIN,
        role: staff.role,
        sid: session.id,
      }),
      refreshToken,
      user: presentAdmin(staff),
    };
  }

  const user = await runAsSystem('reload subject on refresh', () =>
    prisma.tenantUser.findUnique({ where: { id: session.tenantUserId }, include: { tenant: true } }),
  );

  if (!user || user.deletedAt) {
    await revokeSession(session.id, 'subject no longer active');
    throw new UnauthorizedError('This account is no longer active.');
  }

  try {
    assertTenantUsable(user);
  } catch (error) {
    await revokeSession(session.id, 'tenant or user no longer usable');
    throw error;
  }

  return {
    accessToken: signAccessToken({
      sub: user.id,
      email: user.email,
      realm: REALM.TENANT,
      role: user.role,
      tenantId: user.tenantId,
      sid: session.id,
    }),
    refreshToken,
    user: presentTenantUser(user),
    tenant: { id: user.tenant.id, slug: user.tenant.slug, name: user.tenant.name },
  };
}

/** @param {string} sessionId */
export async function logout(sessionId) {
  await revokeSession(sessionId, 'user signed out');
  await recordAudit({ action: 'auth.logout', entityType: 'Session', entityId: sessionId });
}

/**
 * @param {'ADMIN_STAFF'|'TENANT_USER'} subjectType
 * @param {string} subjectId
 * @param {string} [exceptSessionId]
 */
export async function logoutEverywhere(subjectType, subjectId, exceptSessionId) {
  const count = await revokeAllSessions(subjectType, subjectId, exceptSessionId);
  await recordAudit({
    action: 'auth.logout_all',
    entityType: subjectType === REALM.ADMIN ? 'AdminStaff' : 'TenantUser',
    entityId: subjectId,
    after: { revokedSessions: count },
  });
  return count;
}

// -----------------------------------------------------------------------------
// Presenters — the only shapes these users are ever serialised in
// -----------------------------------------------------------------------------

/** @param {import('@prisma/client').AdminStaff} staff */
export function presentAdmin(staff) {
  return {
    id: staff.id,
    email: staff.email,
    firstName: staff.firstName,
    lastName: staff.lastName,
    role: staff.role,
    status: staff.status,
    avatarUrl: staff.avatarUrl,
    lastLoginAt: staff.lastLoginAt,
  };
}

/** @param {import('@prisma/client').TenantUser} user */
export function presentTenantUser(user) {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    status: user.status,
    avatarUrl: user.avatarUrl,
    tenantId: user.tenantId,
    lastLoginAt: user.lastLoginAt,
  };
}
