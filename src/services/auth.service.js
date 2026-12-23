import { permissionListOf } from './admin-access.service.js';
import { notifyMember, notifyStaff, RESET_URL } from './people-notification.service.js';
import { memberFacts } from './tenant-access.service.js';
import { maskEmail } from '../lib/pii.js';
import { env } from '../config/env.js';
import * as counters from '../lib/counter-store.js';
import { hashPassword, randomToken, verifyPassword } from '../lib/crypto.js';
import { ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import {
  countChallengeAttempt,
  issueChallenge,
  readChallenge,
  secondFactorMethod,
  spendChallenge,
  verifyChallengeCode,
} from './two-factor.service.js';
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

const lockedOut = (seconds) =>
  new UnauthorizedError(
    `Too many failed sign-in attempts. Try again in ${Math.ceil(seconds / 60) || 1} minute(s).`,
  );

/** Forget failed attempts against every name a member of staff signs in with (unlock, reset). */
export async function clearAdminLoginAttempts(staff) {
  for (const name of [staff.email, staff.loginId].filter(Boolean)) {
    await counters.reset(attemptKey(REALM.ADMIN, name));
  }
}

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

/*
 * Security phase: the same work whether or not the account exists.
 *
 * `verifyPassword('', …)` returns at once, while a real check costs an argon2
 * run (~50–100 ms). That difference alone told an attacker which addresses
 * have accounts, however carefully the error messages matched. An unknown
 * name is now checked against a throwaway hash of the same cost.
 */
let dummyHash = null;
function dummyPasswordHash() {
  dummyHash ??= hashPassword(randomToken(24));
  return dummyHash;
}
async function checkPassword(storedHash, password) {
  return verifyPassword(storedHash || (await dummyPasswordHash()), password).then((result) =>
    storedHash ? result : { valid: false, needsRehash: false },
  );
}

/**
 * @param {'ADMIN_STAFF'|'TENANT_USER'} realm
 * @param {string} email
 */
async function assertNotLockedOut(realm, email) {
  const key = attemptKey(realm, email);
  const attempts = await counters.peek(key);
  if (attempts >= env.LOGIN_MAX_ATTEMPTS) throw lockedOut(await counters.ttlSeconds(key));
}

/** @param {'ADMIN_STAFF'|'TENANT_USER'} realm @param {string} email */
async function noteFailedAttempt(realm, email) {
  const count = await counters.increment(attemptKey(realm, email), LOCKOUT_WINDOW_MS());
  // Phase 40.9: the moment a workspace sign-in locks, its owner hears about it
  // (staff are told by noteFailedStaffAttempt). Once per lock, never for an
  // address nobody uses.
  if (count === env.LOGIN_MAX_ATTEMPTS && realm === REALM.TENANT) await tellMemberLocked(email);
  if (count >= env.LOGIN_MAX_ATTEMPTS) {
    log.warn({ realm, email: maskEmail(email) }, 'Account locked after repeated failed sign-in attempts');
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
 * Staff sign in with their Login ID or their work email (Phase 40.3).
 *
 * Two lockouts stack. The counter keyed by what was typed stops guessing
 * against names that do not exist, so the answer for "no such account" looks
 * the same as for a real one. The counter on the account itself survives
 * restarts, shows on the Staff screen, and a Super Admin can lift it.
 *
 * @param {{login: string, password: string, ip?: string, userAgent?: string}} params
 */
export async function loginAdmin({ login, email, password, ip, userAgent }) {
  const name = (login ?? email).trim().toLowerCase();
  await assertNotLockedOut(REALM.ADMIN, name);

  const staff = await runAsSystem('admin login precedes any tenant scope', () =>
    prisma.adminStaff.findFirst({
      where: name.includes('@') ? { email: name } : { loginId: name },
    }),
  );

  if (staff?.lockedUntil && staff.lockedUntil > new Date()) {
    await recordAudit({
      action: 'auth.login.rejected',
      entityType: 'AdminStaff',
      entityId: staff.id,
      reason: 'locked',
      actor: { type: REALM.ADMIN, id: staff.id, email: staff.email },
    });
    throw lockedOut((staff.lockedUntil.getTime() - Date.now()) / 1000);
  }

  const result = await checkPassword(staff?.passwordHash, password);

  if (!staff || !result.valid || staff.deletedAt) {
    await noteFailedAttempt(REALM.ADMIN, name);
    if (staff && !staff.deletedAt) await noteFailedStaffAttempt(staff);
    await recordAudit({
      action: 'auth.login.failed',
      entityType: 'AdminStaff',
      entityId: staff?.id,
      reason: staff ? 'bad_password' : 'unknown_login',
      actor: { type: REALM.ADMIN, email: staff?.email ?? name },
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

  await counters.reset(attemptKey(REALM.ADMIN, name));
  await upgradeHashIfNeeded(REALM.ADMIN, staff.id, password, result.needsRehash);

  // Phase 40.4 / security phase: the password earns a challenge, not a
  // session. Staff always have a second step — an emailed code by default, the
  // authenticator app once they set it up.
  if (secondFactorMethod(REALM.ADMIN, staff)) {
    return issueChallenge(REALM.ADMIN, staff);
  }

  return completeAdminSignIn(staff, { ip, userAgent });
}

/**
 * The second step: the challenge from the password step, and a code from the
 * authenticator app or a recovery code. Wrong codes count towards the same
 * lockout as wrong passwords.
 *
 * @param {{challenge: string, code: string, ip?: string, userAgent?: string}} params
 */
export async function loginAdminSecondFactor({ challenge, code, ip, userAgent }) {
  const pending = await readChallenge(challenge, REALM.ADMIN);
  const staff = await runAsSystem('admin second factor', () =>
    prisma.adminStaff.findFirst({ where: { id: pending.sub, deletedAt: null } }),
  );
  // The way they confirm must still be the way the challenge was issued for.
  if (!staff || staff.status !== 'ACTIVE' || secondFactorMethod(REALM.ADMIN, staff) !== pending.method) {
    throw new UnauthorizedError('That sign-in has expired. Enter your password again.');
  }
  if (staff.lockedUntil && staff.lockedUntil > new Date()) {
    throw lockedOut((staff.lockedUntil.getTime() - Date.now()) / 1000);
  }

  const used = await verifyChallengeCode(REALM.ADMIN, staff, pending, code);
  if (!used) {
    await countChallengeAttempt(pending.jti);
    await noteFailedStaffAttempt(staff);
    await recordAudit({
      action: 'auth.2fa.failed',
      entityType: 'AdminStaff',
      entityId: staff.id,
      reason: pending.method,
      actor: { type: REALM.ADMIN, id: staff.id, email: staff.email },
    });
    throw new UnauthorizedError('That code is not right.');
  }
  await spendChallenge(pending.jti);
  return completeAdminSignIn(staff, { ip, userAgent, secondFactor: used });
}

/** A session for a member of staff who has proved who they are. */
async function completeAdminSignIn(staff, { ip, userAgent, secondFactor = null }) {
  const { sessionId, refreshToken, expiresAt } = await issueRefreshToken({
    subjectType: REALM.ADMIN,
    subjectId: staff.id,
    ipAddress: ip,
    userAgent,
  });

  const signedIn = await runAsSystem('stamp last login', () =>
    prisma.adminStaff.update({
      where: { id: staff.id },
      data: { lastLoginAt: new Date(), failedLoginCount: 0, lockedUntil: null },
    }),
  );

  await recordAudit({
    action: 'auth.login.succeeded',
    entityType: 'AdminStaff',
    entityId: staff.id,
    actor: { type: REALM.ADMIN, id: staff.id, email: staff.email },
    ...(secondFactor ? { after: { secondFactor } } : {}),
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
    user: { ...presentAdmin(signedIn), permissions: await permissionListOf(staff) },
  };
}

async function tellMemberLocked(email) {
  const member = await runAsSystem('find the locked member', () =>
    prisma.tenantUser.findFirst({ where: { email, deletedAt: null, status: 'ACTIVE' }, select: { id: true } }),
  );
  if (!member) return;
  await notifyMember(member.id, {
    templateKey: 'account.locked',
    idempotencyKey: `locked:member:${member.id}:${Math.floor(Date.now() / LOCKOUT_WINDOW_MS())}`,
    data: { attempts: env.LOGIN_MAX_ATTEMPTS, minutes: env.LOGIN_LOCKOUT_MIN, resetUrl: RESET_URL('TENANT') },
    inApp: false,
  });
}

/** One more wrong password against a real account; locks it at the limit. */
async function noteFailedStaffAttempt(staff) {
  // Security phase: counted in the database, not from the copy read earlier —
  // parallel wrong passwords all read the same count and the lock came late.
  const counted = await runAsSystem('count a failed staff sign-in', () =>
    prisma.adminStaff.update({
      where: { id: staff.id },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    }),
  );
  const count = counted.failedLoginCount;
  const locks = count >= env.LOGIN_MAX_ATTEMPTS;
  if (locks) {
    await runAsSystem('lock a staff account', () =>
      prisma.adminStaff.update({
        where: { id: staff.id },
        data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCKOUT_WINDOW_MS()) },
      }),
    );
  }
  if (locks) {
    log.warn({ staffId: staff.id }, 'Staff account locked after repeated failed sign-in attempts');
    await notifyStaff(staff.id, {
      templateKey: 'account.locked',
      idempotencyKey: `locked:staff:${staff.id}:${Date.now()}`,
      data: { attempts: count, minutes: env.LOGIN_LOCKOUT_MIN, resetUrl: RESET_URL('ADMIN') },
      inApp: false,
    });
    await recordAudit({
      action: 'staff.locked',
      entityType: 'AdminStaff',
      entityId: staff.id,
      reason: `${count} failed attempts`,
      after: { lockedMinutes: env.LOGIN_LOCKOUT_MIN },
      actor: { type: REALM.ADMIN, email: staff.email },
    });
  }
}

// -----------------------------------------------------------------------------
// Changing your own password
// -----------------------------------------------------------------------------

/**
 * Change your own password, knowing the current one. This is also how a
 * temporary password handed over by a Super Admin is replaced — until then the
 * console refuses everything else (`mustChangePassword`).
 *
 * Every other session is signed out: if someone else knew the old password,
 * changing it must also cut them off.
 *
 * @param {{realm: 'ADMIN_STAFF'|'TENANT_USER', userId: string, sessionId?: string, currentPassword: string, newPassword: string}} params
 */
export async function changeOwnPassword({ realm, userId, sessionId, currentPassword, newPassword }) {
  const isAdmin = realm === REALM.ADMIN;
  const subject = await runAsSystem('load the account changing its password', () =>
    isAdmin
      ? prisma.adminStaff.findFirst({ where: { id: userId, deletedAt: null } })
      : prisma.tenantUser.findFirst({ where: { id: userId, deletedAt: null } }),
  );
  if (!subject) throw new NotFoundError('Account');

  const current = await verifyPassword(subject.passwordHash ?? '', currentPassword);
  if (!current.valid) {
    await recordAudit({
      action: 'auth.password.change_failed',
      entityType: isAdmin ? 'AdminStaff' : 'TenantUser',
      entityId: subject.id,
      reason: 'wrong_current_password',
    });
    throw new ValidationError([{ path: 'currentPassword', message: 'Your current password is not right.' }]);
  }
  if ((await verifyPassword(subject.passwordHash, newPassword)).valid) {
    throw new ValidationError([
      { path: 'newPassword', message: 'Choose a password different from the current one.' },
    ]);
  }

  const passwordHash = await hashPassword(newPassword);
  const updated = await runAsSystem('change own password', () =>
    isAdmin
      ? prisma.adminStaff.update({
          where: { id: userId },
          data: {
            passwordHash,
            mustChangePassword: false,
            passwordChangedAt: new Date(),
            failedLoginCount: 0,
            lockedUntil: null,
          },
        })
      : prisma.tenantUser.update({ where: { id: userId }, data: { passwordHash, mustChangePassword: false } }),
  );

  const revoked = await revokeAllSessions(realm, userId, sessionId);
  await recordAudit({
    action: 'auth.password.changed',
    entityType: isAdmin ? 'AdminStaff' : 'TenantUser',
    entityId: userId,
    after: { wasTemporary: Boolean(subject.mustChangePassword), revokedSessions: revoked },
  });

  // Phase 40.9: a security notice, in case it was not them.
  const notice = {
    templateKey: 'account.password_changed',
    data: { changedAt: new Date().toISOString(), resetUrl: RESET_URL(isAdmin ? 'ADMIN' : 'TENANT') },
    inApp: false,
  };
  if (isAdmin) await notifyStaff(userId, notice);
  else await notifyMember(userId, notice);

  return {
    revokedSessions: revoked,
    user: isAdmin
      ? { ...presentAdmin(updated), permissions: await permissionListOf(updated) }
      : { ...presentTenantUser(updated), ...(await memberFacts(updated)) },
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

  /*
   * Security phase: the password is checked **before** anything about the
   * address is said. The workspace list used to come back for any password —
   * so typing somebody's email with `x` as the password named every company
   * they worked for. Now only the workspaces this password opens are listed,
   * and a wrong password gets the same answer as an unknown address.
   */
  const checks = candidates.length
    ? await Promise.all(candidates.map((candidate) => checkPassword(candidate.passwordHash, password)))
    : [await checkPassword(null, password)];
  const matching = candidates
    .map((candidate, index) => ({ user: candidate, result: checks[index] }))
    .filter((entry) => entry.result.valid);

  if (matching.length > 1 && !tenantSlug) {
    return {
      requiresTenantSelection: true,
      tenants: matching.map(({ user: u }) => ({ slug: u.tenant.slug, name: u.tenant.name })),
    };
  }

  const user = matching[0]?.user;
  const result = matching[0]?.result;

  if (!user || !result.valid) {
    const known = candidates[0];
    await noteFailedAttempt(REALM.TENANT, email);
    await recordAudit({
      action: 'auth.login.failed',
      entityType: 'TenantUser',
      entityId: known?.id,
      tenantId: known?.tenantId,
      reason: known ? 'bad_password' : 'unknown_email',
      actor: { type: REALM.TENANT, email },
    });
    throw invalidCredentials();
  }

  assertTenantUsable(user);

  await counters.reset(attemptKey(REALM.TENANT, email));
  await upgradeHashIfNeeded(REALM.TENANT, user.id, password, result.needsRehash);

  // Security phase: workspace people who turned two-step sign-in on get a
  // challenge here, exactly like staff.
  if (secondFactorMethod(REALM.TENANT, user)) {
    return issueChallenge(REALM.TENANT, user);
  }

  return completeTenantSignIn(user, { ip, userAgent });
}

/**
 * The second step of a workspace sign-in. Wrong codes count towards the same
 * lockout as wrong passwords, and kill the challenge after a few.
 *
 * @param {{challenge: string, code: string, ip?: string, userAgent?: string}} params
 */
export async function loginTenantSecondFactor({ challenge, code, ip, userAgent }) {
  const pending = await readChallenge(challenge, REALM.TENANT);
  const user = await runAsSystem('tenant second factor', () =>
    prisma.tenantUser.findFirst({ where: { id: pending.sub, deletedAt: null }, include: { tenant: true } }),
  );
  if (!user || secondFactorMethod(REALM.TENANT, user) !== pending.method) {
    throw new UnauthorizedError('That sign-in has expired. Enter your password again.');
  }
  assertTenantUsable(user);
  await assertNotLockedOut(REALM.TENANT, user.email);

  const used = await verifyChallengeCode(REALM.TENANT, user, pending, code);
  if (!used) {
    await countChallengeAttempt(pending.jti);
    await noteFailedAttempt(REALM.TENANT, user.email);
    await recordAudit({
      action: 'auth.2fa.failed',
      entityType: 'TenantUser',
      entityId: user.id,
      tenantId: user.tenantId,
      reason: pending.method,
      actor: { type: REALM.TENANT, id: user.id, email: user.email },
    });
    throw new UnauthorizedError('That code is not right.');
  }
  await spendChallenge(pending.jti);
  return completeTenantSignIn(user, { ip, userAgent, secondFactor: used });
}

/** A session for a workspace member who has proved who they are. */
export async function completeTenantSignIn(user, { ip, userAgent, secondFactor = null }) {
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
    ...(secondFactor ? { after: { secondFactor } } : {}),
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
    user: { ...presentTenantUser(user), ...(await memberFacts(user)) },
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
      user: { ...presentAdmin(staff), permissions: await permissionListOf(staff) },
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
    user: { ...presentTenantUser(user), ...(await memberFacts(user)) },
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
    loginId: staff.loginId ?? null,
    firstName: staff.firstName,
    lastName: staff.lastName,
    role: staff.role,
    status: staff.status,
    avatarUrl: staff.avatarUrl,
    lastLoginAt: staff.lastLoginAt,
    mustChangePassword: Boolean(staff.mustChangePassword),
    twoFactorEnabled: Boolean(staff.totpEnabledAt),
  };
}

/**
 * Callers add `memberFacts(user)` (Phase 40.5–40.6): permissions and the
 * role's name, which the dashboard shows and hides by.
 *
 * @param {import('@prisma/client').TenantUser} user
 */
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
    twoFactorMethod: user.totpEnabledAt ? 'app' : user.mfaEmailEnabledAt ? 'email' : null,
  };
}
