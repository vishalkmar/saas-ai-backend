import { env } from '../config/env.js';
import { hashPassword, hashSecret, randomToken } from '../lib/crypto.js';
import { ConflictError, ForbiddenError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import {
  heldTenantRole,
  MEMBER_ACCESS_SELECT,
  memberOverridesOf,
  permissionsOfMember,
} from './tenant-access.service.js';
import {
  actorName,
  MEMBER_SIGN_IN_URL,
  notifyMember,
  tellMemberAccessChanged,
} from './people-notification.service.js';
import {
  assertMayAssign,
  assertMayManageMember,
  createTenantRole,
  deleteTenantRole,
  resolveRoleChoice,
} from './tenant-role.service.js';
import { generateTemporaryPassword } from './staff.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { assertFeature, resolvePlanForTenant } from './plan.service.js';
import { revokeAllSessions } from './token.service.js';
import { maskEmail } from '../lib/pii.js';

const log = createLogger('workspace');

/**
 * A customer administering their own workspace (Phase 12).
 *
 * Every function here is called by a signed-in tenant user acting on their
 * **own** workspace, so `tenantId` always comes from the authenticated session
 * and never from the request body. A route that accepted a tenant id from the
 * client would be a route that lets one customer edit another.
 */

// =============================================================================
//  Profile and branding (module 12.03)
// =============================================================================

/**
 * Everything the dashboard shell needs to render itself: who the workspace is,
 * what plan it is on, and what that plan allows.
 *
 * One request rather than three, because the shell cannot draw its navigation
 * until it knows which features are gated — three requests would be three
 * chances to render a menu that is briefly wrong.
 */
export async function getWorkspace(tenantId) {
  const [tenant, plan, usage] = await Promise.all([
    runAsSystem('load the workspace', () =>
      prisma.tenant.findFirst({
        where: { id: tenantId, deletedAt: null },
        include: {
          ownerUser: { select: { id: true, email: true, firstName: true, lastName: true } },
        },
      }),
    ),
    resolvePlanForTenant(tenantId),
    countUsage(tenantId),
  ]);

  if (!tenant) throw new NotFoundError('Workspace');

  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    legalName: tenant.legalName,
    status: tenant.status,
    contactEmail: tenant.contactEmail,
    contactPhone: tenant.contactPhone,
    website: tenant.website,
    industry: tenant.industry,
    address: {
      line1: tenant.addressLine1,
      line2: tenant.addressLine2,
      city: tenant.city,
      state: tenant.state,
      postalCode: tenant.postalCode,
      country: tenant.country,
    },
    gstin: tenant.gstin,
    timezone: tenant.timezone,
    branding: { logoUrl: tenant.logoUrl, brandColor: tenant.brandColor },
    owner: tenant.ownerUser,
    plan,
    /*
     * Usage travels with the quotas rather than being fetched separately, so
     * "3 of 5 agents" is one fact from one moment. Two requests can disagree,
     * and a progress bar reading 6 of 5 is what that looks like.
     */
    usage,
    activatedAt: tenant.activatedAt,
  };
}

/** Live counts against the quotas that are countable today. */
async function countUsage(tenantId) {
  const [agents, dataSources, teamMembers] = await runAsSystem('count workspace usage', () =>
    Promise.all([
      prisma.agent.count({ where: { tenantId, deletedAt: null, purpose: 'CHAT' } }),
      prisma.dataSource.count({ where: { tenantId, deletedAt: null, type: { notIn: ['RECORD', 'DATABASE_TABLE'] } } }),
      prisma.tenantUser.count({ where: { tenantId, deletedAt: null } }),
    ]),
  );

  return { maxAgents: agents, maxDataSources: dataSources, maxTeamMembers: teamMembers };
}

const PROFILE_FIELDS = [
  'name',
  'legalName',
  'contactEmail',
  'contactPhone',
  'website',
  'industry',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'postalCode',
  'country',
  'gstin',
  'timezone',
];

/**
 * Update the company details.
 *
 * `slug` and `status` are deliberately not editable here. The slug appears in
 * widget embed codes and API examples the customer has already deployed, and
 * status is a provisioning decision that belongs to an admin — a customer
 * suspending or reactivating themselves is not a thing.
 */
export async function updateProfile(tenantId, patch) {
  const before = await requireWorkspace(tenantId);

  const data = Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => PROFILE_FIELDS.includes(key) && value !== undefined),
  );

  if (Object.keys(data).length === 0) {
    throw new InvalidStateError('Nothing to update.');
  }

  const updated = await runAsSystem('update the workspace profile', () =>
    prisma.tenant.update({ where: { id: tenantId }, data }),
  );

  await recordAudit({
    action: 'tenant.profile_updated',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    before: pick(before, Object.keys(data)),
    after: pick(updated, Object.keys(data)),
  });

  log.info({ tenantId, fields: Object.keys(data) }, 'Workspace profile updated');
  return getWorkspace(tenantId);
}

/**
 * Branding for the embeddable widget.
 *
 * Gated on the `custom_branding` flag — the first place a plan flag actually
 * stops a **write** rather than only hiding a menu item. The UI hides the form
 * on a plan without it; this refuses the request, because a hidden form is a
 * convenience and the check is the boundary.
 */
export async function updateBranding(tenantId, { logoUrl, brandColor }) {
  await assertFeature(tenantId, 'custom_branding');

  const before = await requireWorkspace(tenantId);

  const updated = await runAsSystem('update workspace branding', () =>
    prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(logoUrl === undefined ? {} : { logoUrl }),
        ...(brandColor === undefined ? {} : { brandColor }),
      },
    }),
  );

  await recordAudit({
    action: 'tenant.branding_updated',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    before: { logoUrl: before.logoUrl, brandColor: before.brandColor },
    after: { logoUrl: updated.logoUrl, brandColor: updated.brandColor },
  });

  return { logoUrl: updated.logoUrl, brandColor: updated.brandColor };
}

// =============================================================================
//  Team (module 12.04)
// =============================================================================

const TEAM_SELECT = {
  id: true,
  tenantId: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  status: true,
  avatarUrl: true,
  invitedAt: true,
  acceptedAt: true,
  lastLoginAt: true,
  createdAt: true,
  customRoleId: true,
  customRole: { select: { id: true, name: true, tenantId: true, side: true } },
  // Phase 40.8.
  phone: true,
  mustChangePassword: true,
  permissionOverrides: {
    where: { permission: { side: 'TENANT' } },
    select: { effect: true, permission: { select: { key: true } } },
  },
};

/**
 * A member as the team screen shows them (Phase 40.6): `role` stays the
 * built-in enum, and `roleId` / `roleName` name the role that actually
 * decides their access — a built-in one, or the workspace's own.
 */
function presentMember(row) {
  const {
    customRole: _customRole,
    customRoleId: _customRoleId,
    tenantId: _tenantId,
    permissionOverrides: _overrides,
    ...rest
  } = row;
  const held = heldTenantRole(row);
  const { allow, deny } = memberOverridesOf(row);
  // `exceptions` (40.8): how many permissions differ from their role.
  return { ...rest, roleId: held.id, roleName: held.name, customRole: !held.system, exceptions: allow.size + deny.size };
}

export async function listTeam(tenantId) {
  const [members, plan] = await Promise.all([
    runAsSystem('list the team', () =>
      prisma.tenantUser.findMany({
        where: { tenantId, deletedAt: null },
        select: TEAM_SELECT,
        orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
      }),
    ),
    resolvePlanForTenant(tenantId),
  ]);

  return {
    data: members.map(presentMember),
    seats: { used: members.length, limit: plan?.quotas?.maxTeamMembers ?? null },
  };
}

/**
 * Invite somebody.
 *
 * Carries a **set-password link, never a password** — the same single-use token
 * flow as activation and reset. Nobody, including us, ever knows their password.
 *
 * The role is a built-in one (`EDITOR`) or the id of one of the workspace's
 * own (Phase 40.6), and no bigger than the inviter's own access.
 *
 * @param {string} tenantId
 * @param {{email: string, firstName: string, lastName: string, role: string}} payload
 * @param {{ permissions: Set<string> }} actor
 */
export async function inviteMember(tenantId, payload, actor) {
  // Phase 40.8: a role typed by name is created here, empty, for them.
  if (payload.newRoleName) {
    const role = await createTenantRole(tenantId, actor, { name: payload.newRoleName, permissions: [] });
    try {
      return await addMember(tenantId, { ...payload, role: role.id }, actor);
    } catch (error) {
      await deleteTenantRole(tenantId, role.id).catch(() => {});
      throw error;
    }
  }
  return addMember(tenantId, payload, actor);
}

async function addMember(tenantId, payload, actor) {
  const choice = await resolveRoleChoice(tenantId, payload.role);
  assertMayAssign(actor, choice);
  const workspace = await requireWorkspace(tenantId);
  const plan = await resolvePlanForTenant(tenantId);

  const existing = await runAsSystem('check for an existing member', () =>
    prisma.tenantUser.findFirst({ where: { tenantId, email: payload.email, deletedAt: null } }),
  );
  if (existing) {
    throw new ConflictError('Somebody with that email is already in this workspace.');
  }

  /*
   * The seat check lives here, at the write, and counts live rows.
   *
   * Checking it only on the screen means two people inviting at once both see a
   * free seat and both succeed. This is not a transaction either — but it
   * narrows the window to microseconds, and one seat over is a billing
   * conversation rather than a security one.
   */
  const limit = plan?.quotas?.maxTeamMembers;
  if (limit != null && limit > 0) {
    const used = await runAsSystem('count seats', () =>
      prisma.tenantUser.count({ where: { tenantId, deletedAt: null } }),
    );
    if (used >= limit) {
      throw new ForbiddenError(
        `Your plan includes ${limit} team ${limit === 1 ? 'member' : 'members'}. Upgrade to add more.`,
      );
    }
  }

  const token = randomToken(32);
  // Phase 40.8: ready at once, with a temporary password shown only now.
  const withPassword = payload.setup === 'password';
  const temporaryPassword = withPassword ? (payload.temporaryPassword ?? generateTemporaryPassword()) : null;
  const passwordHash = withPassword ? await hashPassword(temporaryPassword) : null;

  const member = await runAsSystem('invite a team member', () =>
    prisma.$transaction(async (tx) => {
      const created = await tx.tenantUser.create({
        data: {
          tenantId,
          email: payload.email,
          firstName: payload.firstName,
          lastName: payload.lastName,
          phone: payload.phone ?? null,
          role: choice.role,
          customRoleId: choice.customRoleId,
          status: withPassword ? 'ACTIVE' : 'INVITED',
          passwordHash,
          mustChangePassword: withPassword,
          invitedById: getContext()?.actorId ?? null,
          invitedAt: new Date(),
          ...(withPassword ? { acceptedAt: new Date() } : {}),
        },
        select: TEAM_SELECT,
      });
      if (withPassword) return created;

      await tx.passwordResetToken.create({
        data: {
          subjectType: 'TENANT_USER',
          tenantUserId: created.id,
          tokenHash: hashSecret(token),
          expiresAt: new Date(Date.now() + 14 * 86_400_000),
        },
      });

      return created;
    }),
  );

  await recordAudit({
    action: withPassword ? 'tenant.member_created' : 'tenant.member_invited',
    entityType: 'TenantUser',
    entityId: member.id,
    tenantId,
    after: { email: member.email, role: choice.name, setup: withPassword ? 'password' : 'invite' },
  });

  if (withPassword) {
    log.info({ tenantId, memberId: member.id, role: choice.name }, 'Team member created with a temporary password');
    // Phase 40.9: where and as whom to sign in. Never the password.
    await notifyMember(member.id, {
      templateKey: 'member.account_created',
      idempotencyKey: `member-created:${member.id}`,
      data: {
        email: member.email,
        roleName: choice.name,
        signInUrl: MEMBER_SIGN_IN_URL(),
        createdBy: await actorName(),
      },
      title: `Welcome to ${workspace.name}`,
      body: `You are ${choice.name}.`,
      link: '/app',
    });
    return { ...presentMember(member), temporaryPassword };
  }

  await sendTemplatedEmail({
    templateKey: 'account.welcome',
    to: member.email,
    tenantId,
    idempotencyKey: `invite:${member.id}`,
    data: {
      firstName: member.firstName,
      tenantName: workspace.name,
      planName: plan?.planName ?? '',
      inviteUrl: `${env.APP_PUBLIC_URL}/set-password?token=${encodeURIComponent(token)}`,
      expiryHours: 24 * 14,
    },
  }).catch((error) => log.error({ err: error, tenantId }, 'Invite email failed'));

  log.info({ tenantId, memberId: member.id, role: choice.name }, 'Team member invited');
  return presentMember(member);
}

/**
 * Change somebody's role: a built-in one, or one of the workspace's own.
 *
 * Refuses to remove the **last Owner**. A workspace with no Owner is one where
 * nobody can invite, change billing, or restore the situation — it takes an
 * admin to unlock, which is a support ticket caused entirely by allowing it.
 *
 * Refuses, too, to touch someone who can do more than the actor, or to hand
 * out a role bigger than the actor's own (Phase 40.6).
 *
 * @param {{ permissions: Set<string> }} actor
 */
/** The member's access fields, fresh: after a change, to compare with before. */
async function reloadAccess(memberId) {
  return runAsSystem('reload member access', () =>
    prisma.tenantUser.findUnique({ where: { id: memberId }, select: MEMBER_ACCESS_SELECT }),
  );
}

export async function changeRole(tenantId, memberId, roleChoice, actorId, actor) {
  const target = await assertMayManageMember(actor, tenantId, memberId);
  const member = await requireMember(tenantId, memberId);
  const choice = await resolveRoleChoice(tenantId, roleChoice, member.role);
  assertMayAssign(actor, choice);

  const before = heldTenantRole(target);
  if (before.id === roleChoice) {
    throw new InvalidStateError('That member already has this role.');
  }

  if (member.role === 'OWNER' && choice.role !== 'OWNER') {
    await assertNotLastOwner(tenantId, memberId);
  }

  const updated = await runAsSystem('change a member role', () =>
    prisma.tenantUser.update({
      where: { id: memberId },
      data: { role: choice.role, customRoleId: choice.customRoleId },
      select: TEAM_SELECT,
    }),
  );

  await recordAudit({
    action: 'tenant.member_role_changed',
    entityType: 'TenantUser',
    entityId: memberId,
    tenantId,
    before: { role: before.name },
    after: { role: choice.name },
  });

  /*
   * Permissions are read fresh on every request (Phase 40.5), so the change
   * already holds on their next click. Sessions are still ended when they
   * lose anything: a dashboard left open keeps showing what it loaded, and
   * signing in again is the clean way to see the new access.
   */
  const was = permissionsOfMember(target);
  const now = permissionsOfMember(await reloadAccess(memberId));
  const lost = [...was].some((key) => !now.has(key));
  if (lost) {
    await revokeAllSessions('TENANT_USER', memberId);
    log.info({ tenantId, memberId }, 'Sessions revoked after a role change took access away');
  }
  await tellMemberAccessChanged(memberId, choice.name, was, now, lost);

  if (actorId === memberId) {
    log.warn({ tenantId, memberId }, 'A member changed their own role');
  }

  return presentMember(updated);
}

/**
 * Remove somebody.
 *
 * Soft delete, and every session revoked in the same breath. A removal that
 * leaves a live access token is a removal that has not happened yet.
 */
export async function removeMember(tenantId, memberId, actorId, actor) {
  await assertMayManageMember(actor, tenantId, memberId);
  const member = await requireMember(tenantId, memberId);

  if (memberId === actorId) {
    throw new InvalidStateError('You cannot remove yourself. Ask another Owner to do it.');
  }

  if (member.role === 'OWNER') await assertNotLastOwner(tenantId, memberId);

  await runAsSystem('remove a team member', () =>
    prisma.tenantUser.update({
      where: { id: memberId },
      data: { deletedAt: new Date(), status: 'DISABLED' },
    }),
  );

  await revokeAllSessions('TENANT_USER', memberId);

  await recordAudit({
    action: 'tenant.member_removed',
    entityType: 'TenantUser',
    entityId: memberId,
    tenantId,
    before: { email: member.email, role: member.role, status: member.status },
    after: { status: 'DISABLED' },
  });

  log.warn({ tenantId, memberId, email: maskEmail(member.email) }, 'Team member removed');
  const workspace = await requireWorkspace(tenantId);
  await notifyMember(memberId, {
    templateKey: 'account.disabled',
    data: { placeName: workspace.name, changedBy: await actorName() },
    inApp: false,
  });
  return { removed: true };
}

/** Re-issue an invite link for somebody who never accepted. */
export async function resendInvite(tenantId, memberId) {
  const member = await requireMember(tenantId, memberId);
  const workspace = await requireWorkspace(tenantId);

  if (member.status !== 'INVITED') {
    throw new InvalidStateError('That member has already set a password.');
  }

  const token = randomToken(32);

  await runAsSystem('reissue an invite token', async () => {
    // Outstanding tokens are burned first: two live links for one account means
    // an older, possibly intercepted one still works.
    await prisma.passwordResetToken.updateMany({
      where: { tenantUserId: memberId, usedAt: null },
      data: { usedAt: new Date() },
    });

    await prisma.passwordResetToken.create({
      data: {
        subjectType: 'TENANT_USER',
        tenantUserId: memberId,
        tokenHash: hashSecret(token),
        expiresAt: new Date(Date.now() + 14 * 86_400_000),
      },
    });
  });

  await sendTemplatedEmail({
    templateKey: 'account.welcome',
    to: member.email,
    tenantId,
    // No idempotency key: re-sending is the point, and the previous link has
    // just been invalidated, so the recipient needs the new one.
    data: {
      firstName: member.firstName,
      tenantName: workspace.name,
      inviteUrl: `${env.APP_PUBLIC_URL}/set-password?token=${encodeURIComponent(token)}`,
      expiryHours: 24 * 14,
    },
  });

  await recordAudit({
    action: 'tenant.invite_resent',
    entityType: 'TenantUser',
    entityId: memberId,
    tenantId,
  });

  return { sent: true };
}

async function assertNotLastOwner(tenantId, excludingId) {
  const owners = await runAsSystem('count owners', () =>
    prisma.tenantUser.count({
      where: { tenantId, role: 'OWNER', deletedAt: null, id: { not: excludingId } },
    }),
  );

  if (owners === 0) {
    throw new InvalidStateError(
      'This is the only Owner. Make somebody else an Owner first — a workspace with no Owner cannot be administered.',
    );
  }
}

async function requireMember(tenantId, memberId) {
  const member = await runAsSystem('load a team member', () =>
    prisma.tenantUser.findFirst({
      where: { id: memberId, tenantId, deletedAt: null },
      select: { ...TEAM_SELECT, tenantId: true },
    }),
  );
  // Scoped by tenant in the query, so another workspace's user is simply not
  // found rather than found-then-refused.
  if (!member) throw new NotFoundError('Team member');
  return member;
}

async function requireWorkspace(tenantId) {
  const tenant = await runAsSystem('load the workspace', () =>
    prisma.tenant.findFirst({ where: { id: tenantId, deletedAt: null } }),
  );
  if (!tenant) throw new NotFoundError('Workspace');
  return tenant;
}

const pick = (object, keys) => Object.fromEntries(keys.map((k) => [k, object[k]]));

export { TEAM_SELECT };
