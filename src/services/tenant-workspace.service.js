import { env } from '../config/env.js';
import { hashSecret, randomToken } from '../lib/crypto.js';
import { ConflictError, ForbiddenError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { assertFeature, resolvePlanForTenant } from './plan.service.js';
import { revokeAllSessions } from './token.service.js';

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
      prisma.agent.count({ where: { tenantId, deletedAt: null } }),
      prisma.dataSource.count({ where: { tenantId, deletedAt: null } }),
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
    Object.entries(patch).filter(
      ([key, value]) => PROFILE_FIELDS.includes(key) && value !== undefined,
    ),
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
};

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
    data: members,
    seats: { used: members.length, limit: plan?.quotas?.maxTeamMembers ?? null },
  };
}

/**
 * Invite somebody.
 *
 * Carries a **set-password link, never a password** — the same single-use token
 * flow as activation and reset. Nobody, including us, ever knows their password.
 *
 * @param {string} tenantId
 * @param {{email: string, firstName: string, lastName: string, role: string}} payload
 */
export async function inviteMember(tenantId, payload) {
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

  const member = await runAsSystem('invite a team member', () =>
    prisma.$transaction(async (tx) => {
      const created = await tx.tenantUser.create({
        data: {
          tenantId,
          email: payload.email,
          firstName: payload.firstName,
          lastName: payload.lastName,
          role: payload.role,
          status: 'INVITED',
          passwordHash: null,
          invitedById: getContext()?.actorId ?? null,
          invitedAt: new Date(),
        },
        select: TEAM_SELECT,
      });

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
    action: 'tenant.member_invited',
    entityType: 'TenantUser',
    entityId: member.id,
    tenantId,
    after: { email: member.email, role: member.role },
  });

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

  log.info({ tenantId, memberId: member.id, role: member.role }, 'Team member invited');
  return member;
}

/** OWNER > EDITOR > DEVELOPER, for the purpose of "did they lose something". */
const ROLE_RANK = { OWNER: 3, EDITOR: 2, DEVELOPER: 1 };
const isDowngrade = (from, to) => (ROLE_RANK[to] ?? 0) < (ROLE_RANK[from] ?? 0);

/**
 * Change somebody's role.
 *
 * Refuses to remove the **last Owner**. A workspace with no Owner is one where
 * nobody can invite, change billing, or restore the situation — it takes an
 * admin to unlock, which is a support ticket caused entirely by allowing it.
 */
export async function changeRole(tenantId, memberId, role, actorId) {
  const member = await requireMember(tenantId, memberId);

  if (member.role === role) {
    throw new InvalidStateError('That member already has this role.');
  }

  if (member.role === 'OWNER' && role !== 'OWNER') {
    await assertNotLastOwner(tenantId, memberId);
  }

  const updated = await runAsSystem('change a member role', () =>
    prisma.tenantUser.update({ where: { id: memberId }, data: { role }, select: TEAM_SELECT }),
  );

  await recordAudit({
    action: 'tenant.member_role_changed',
    entityType: 'TenantUser',
    entityId: memberId,
    tenantId,
    before: { role: member.role },
    after: { role },
  });

  /*
   * Role is a JWT claim with a fifteen-minute life, so a change otherwise takes
   * effect on the next refresh. Revoking makes it immediate, which matters on a
   * **demotion**: leaving somebody Owner rights for a quarter of an hour after
   * losing them is exactly the window somebody would use.
   */
  if (isDowngrade(member.role, role)) {
    await revokeAllSessions('TENANT_USER', memberId);
    log.info({ tenantId, memberId }, 'Sessions revoked after a role downgrade');
  }

  if (actorId === memberId) {
    log.warn({ tenantId, memberId }, 'A member changed their own role');
  }

  return updated;
}

/**
 * Remove somebody.
 *
 * Soft delete, and every session revoked in the same breath. A removal that
 * leaves a live access token is a removal that has not happened yet.
 */
export async function removeMember(tenantId, memberId, actorId) {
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

  log.warn({ tenantId, memberId, email: member.email }, 'Team member removed');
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
