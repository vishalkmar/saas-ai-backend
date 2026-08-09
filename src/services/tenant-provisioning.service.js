import { env } from '../config/env.js';
import { hashSecret, randomToken } from '../lib/crypto.js';
import { ConflictError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { issueApiKey } from './api-key.service.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { emitEvent } from './notification.service.js';
import { createSetupFeeInvoice } from './invoice.service.js';
import { changePlan as changeSubscriptionPlan, openingTerms } from './subscription.service.js';
import {
  sendAccountActivatedEmail,
  sendInternalActivationNotice,
  sendPlanChangedEmail,
  sendSuspensionEmail,
} from './tenant-notification.service.js';
import { revokeAllSessions } from './token.service.js';

const log = createLogger('provisioning');

/**
 * The moment a signed deal becomes a working account (spec §7).
 *
 * Everything before this is sales; everything after is product. Activation is
 * deliberately a **single explicit admin action** rather than a side effect of
 * signing — the spec's whole premise is that this platform is admin-provisioned,
 * and a contract signature that silently created a live account would remove
 * the human check that premise exists for.
 */

/**
 * Tenant lifecycle.
 *
 * `CHURNED → ACTIVE` is allowed only while the retention window is still open.
 * After it closes the data is gone, so "reactivating" would hand somebody an
 * empty workspace wearing their old name — worse than making them start again.
 */
const STATUS_TRANSITIONS = {
  PENDING: ['ACTIVE'],
  ACTIVE: ['SUSPENDED', 'CHURNED'],
  SUSPENDED: ['ACTIVE', 'CHURNED'],
  CHURNED: ['ACTIVE'],
};

const TENANT_INCLUDE = {
  ownerUser: { select: { id: true, email: true, firstName: true, lastName: true, status: true } },
  accountManager: { select: { id: true, firstName: true, lastName: true, email: true } },
  subscriptions: {
    orderBy: { createdAt: 'desc' },
    include: { plan: { select: { id: true, key: true, name: true } }, planVersion: true },
  },
};

const AUDITED = ['slug', 'name', 'status', 'contactEmail', 'activatedAt', 'suspendedReason'];

function assertTransition(tenant, next) {
  const allowed = STATUS_TRANSITIONS[tenant.status] ?? [];
  if (!allowed.includes(next)) {
    throw new InvalidStateError(`A ${tenant.status} workspace cannot become ${next}.`, {
      from: tenant.status,
      to: next,
      allowed,
    });
  }
}

// -----------------------------------------------------------------------------
// Activation (modules 6.01, 6.02, 6.03, 6.04, 6.09)
// -----------------------------------------------------------------------------

/**
 * Turn a PENDING tenant into a working account.
 *
 * Everything happens in **one transaction**: the owner, the agent, the API keys
 * and the subscription. A half-provisioned tenant — an owner who can log in to
 * a workspace with no agent, or a subscription with no one able to reach it —
 * is worse than a failed activation somebody can retry.
 *
 * @param {string} tenantId
 * @param {import('zod').infer<typeof import('../schemas/tenant.schemas.js').activateTenantSchema>} payload
 */
export async function activateTenant(tenantId, payload) {
  const tenant = await requireTenant(tenantId);
  assertTransition(tenant, 'ACTIVE');

  const contract = await loadSignedContract(payload.contractId, tenantId);
  const { plan, planVersion } = await loadPlan(payload.planId ?? contract.planId);

  const existingOwner = await runAsSystem('check for an existing owner', () =>
    prisma.tenantUser.findFirst({
      where: { tenantId, email: payload.owner.email, deletedAt: null },
    }),
  );
  if (existingOwner) {
    throw new ConflictError('A user with that email already exists in this workspace.');
  }

  const now = new Date();

  /*
   * Phase 8: a plan that grants a trial starts the subscription in TRIALING,
   * with the first paid period beginning when the trial ends. `openingTerms`
   * owns that decision so activation and any future signup path cannot drift
   * apart on it.
   */
  const terms = openingTerms({ planVersion, contract, now });

  const provisioned = await runAsSystem('activation provisions across the tenant boundary', () =>
    prisma.$transaction(async (tx) => {
      const owner = await tx.tenantUser.create({
        data: {
          tenantId,
          email: payload.owner.email,
          firstName: payload.owner.firstName,
          lastName: payload.owner.lastName,
          role: 'OWNER',
          // INVITED, with no password. They set one through the emailed link —
          // nobody, including us, ever knows their password.
          status: 'INVITED',
          passwordHash: null,
          invitedById: getContext()?.actorId ?? null,
          invitedAt: now,
        },
      });

      const agent = await tx.agent.create({
        data: {
          tenantId,
          name: payload.agentName,
          slug: 'default',
          description: 'Your first agent. Train it from the AI Training Studio.',
          status: 'DRAFT',
          isDefault: true,
        },
      });

      const subscription = await tx.subscription.create({
        data: {
          tenantId,
          planId: plan.id,
          planVersionId: planVersion.id,
          billingCycle: contract.billingCycle,
          currency: contract.currency,
          // From the **contract**, not the plan's list price: an enterprise
          // deal is negotiated, and the customer must be billed what they
          // actually signed.
          amountMinor: contract.recurringAmountMinor,
          ...terms,
        },
      });

      const updated = await tx.tenant.update({
        where: { id: tenantId },
        data: {
          status: 'ACTIVE',
          activatedAt: now,
          activatedById: getContext()?.actorId ?? null,
          ownerUserId: owner.id,
          suspendedAt: null,
          suspendedReason: null,
          churnedAt: null,
          dataRetentionUntil: null,
        },
      });

      await tx.contract.update({ where: { id: contract.id }, data: { tenantId } });

      if (contract.leadId) {
        await tx.lead.update({
          where: { id: contract.leadId },
          data: {
            stage: 'ACTIVATED',
            convertedTenantId: tenantId,
            activities: {
              create: {
                type: 'lead.stage_changed',
                fromStage: 'SIGNED',
                toStage: 'ACTIVATED',
                actorType: 'ADMIN_STAFF',
                actorId: getContext()?.actorId ?? null,
                meta: { reason: 'tenant activated' },
              },
            },
          },
        });
      }

      return { tenant: updated, owner, agent, subscription };
    }),
  );

  // API keys are issued outside the transaction: `issueApiKey` returns the
  // plaintext exactly once, and holding a transaction open across that would
  // mean a rollback silently invalidating a key already shown to somebody.
  const keys = await runAsSystem('issue the starting API keys', async () => [
    await issueApiKey({
      tenantId,
      agentId: provisioned.agent.id,
      name: 'Test key',
      type: 'TEST',
      scopes: ['chat', 'read'],
      createdById: getContext()?.actorId ?? null,
    }),
    await issueApiKey({
      tenantId,
      agentId: provisioned.agent.id,
      name: 'Live key',
      type: 'LIVE',
      scopes: ['chat', 'read'],
      createdById: getContext()?.actorId ?? null,
    }),
  ]);

  const firstLoginToken = await issueFirstLoginToken(provisioned.owner.id);

  /**
   * The setup fee is raised here rather than in the transaction above (module
   * 7.01). Invoicing failing must not undo a working account — the customer can
   * be billed a minute later, but a rolled-back activation means an owner
   * holding a set-password link for a workspace that no longer exists.
   */
  let setupInvoice = null;
  try {
    setupInvoice = await createSetupFeeInvoice({ tenantId, contract });
  } catch (error) {
    log.error(
      { err: error, tenantId, contract: contract.number },
      'Setup-fee invoice failed — the workspace is live and Finance must raise it by hand',
    );
  }

  await recordAudit({
    action: 'tenant.activated',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    before: { status: tenant.status },
    after: {
      status: 'ACTIVE',
      contractNumber: contract.number,
      planKey: plan.key,
      planVersion: planVersion.version,
      amountMinor: contract.recurringAmountMinor,
      ownerEmail: provisioned.owner.email,
      agentId: provisioned.agent.id,
      apiKeysIssued: keys.length,
      setupInvoiceNumber: setupInvoice?.number ?? null,
    },
  });

  if (payload.sendWelcomeEmail) {
    await sendAccountActivatedEmail({
      tenant: provisioned.tenant,
      owner: provisioned.owner,
      plan,
      link: `${env.APP_PUBLIC_URL}/set-password?token=${encodeURIComponent(firstLoginToken)}`,
    }).catch((error) => log.error({ err: error, tenantId }, 'Activation email failed'));
  }

  /*
   * The event carries the fact; the emails beside it are one channel among
   * several. Both are fire-and-forget — the workspace is already live, and a
   * notification failure must not turn a successful activation into a 500.
   */
  await emitEvent(
    'tenant.activated',
    {
      tenantId,
      tenantName: provisioned.tenant.name,
      planName: plan.name,
      ownerEmail: provisioned.owner.email,
    },
    { tenantId },
  ).catch((error) => log.error({ err: error, tenantId }, 'tenant.activated event failed'));

  await sendInternalActivationNotice({
    tenant: provisioned.tenant,
    plan,
    contract,
    owner: provisioned.owner,
  }).catch((error) => log.error({ err: error, tenantId }, 'Internal activation notice failed'));

  log.info(
    { tenantId, slug: provisioned.tenant.slug, planKey: plan.key, contract: contract.number },
    'Tenant activated',
  );

  return {
    tenant: provisioned.tenant,
    owner: provisioned.owner,
    agent: provisioned.agent,
    subscription: provisioned.subscription,
    // Plaintext, returned once. The admin can hand these over on the onboarding
    // call rather than making the customer wait for an email.
    apiKeys: keys.map((k) => ({ id: k.id, name: k.name, type: k.type, key: k.key })),
    setupInvoice: setupInvoice
      ? { id: setupInvoice.id, number: setupInvoice.number, totalMinor: setupInvoice.totalMinor }
      : null,
  };
}

/**
 * A single-use token letting the new owner set their first password.
 *
 * Reuses `PasswordResetToken` rather than inventing a parallel mechanism: the
 * security properties needed are identical (hashed at rest, single use,
 * expiring), and a second half-implemented version of this is exactly how one
 * of them ends up weaker than the other.
 *
 * The window is deliberately long — a new customer may not read the email until
 * Monday, and a dead link on day one is a support call on day two.
 */
async function issueFirstLoginToken(tenantUserId) {
  const token = randomToken(32);

  await runAsSystem('issue a first-login token', () =>
    prisma.passwordResetToken.create({
      data: {
        subjectType: 'TENANT_USER',
        tenantUserId,
        tokenHash: hashSecret(token),
        expiresAt: new Date(Date.now() + 14 * 86_400_000),
      },
    }),
  );

  return token;
}

async function loadSignedContract(contractId, tenantId) {
  const contract = await runAsSystem('load the authorising contract', () =>
    prisma.contract.findUnique({ where: { id: contractId }, include: { lead: true } }),
  );

  if (!contract) throw new NotFoundError('Contract');

  // The gate the whole admin-provisioned model rests on (module 4.09 → 6.01).
  if (contract.status !== 'SIGNED') {
    throw new InvalidStateError(
      'That contract has not been signed. A workspace can only be activated against a signed agreement.',
      { contractStatus: contract.status },
    );
  }

  // A contract belongs to this tenant, or to the lead this tenant came from.
  const belongsHere = contract.tenantId === tenantId || contract.lead?.convertedTenantId === tenantId;

  if (!belongsHere) {
    throw new InvalidStateError('That contract belongs to a different customer.');
  }

  return contract;
}

async function loadPlan(planId) {
  const plan = await runAsSystem('load the plan being activated on', () =>
    prisma.plan.findFirst({
      where: { id: planId, deletedAt: null },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    }),
  );

  if (!plan) throw new NotFoundError('Plan');
  if (!plan.versions[0]) throw new InvalidStateError('That plan has no current pricing version.');

  return { plan, planVersion: plan.versions[0] };
}

// -----------------------------------------------------------------------------
// Suspend / reactivate (module 6.06)
// -----------------------------------------------------------------------------

/**
 * Suspension has to bite immediately and everywhere.
 *
 * Sessions are revoked here, and the auth and API-key layers already re-check
 * tenant status on every refresh and every key use (Phase 2), so a suspended
 * customer stops working within one access-token lifetime rather than whenever
 * somebody remembers to disable each user.
 */
export async function suspendTenant(tenantId, reason) {
  const tenant = await requireTenant(tenantId);
  assertTransition(tenant, 'SUSPENDED');

  const updated = await runAsSystem('suspend a workspace', () =>
    prisma.tenant.update({
      where: { id: tenantId },
      data: { status: 'SUSPENDED', suspendedAt: new Date(), suspendedReason: reason },
      include: TENANT_INCLUDE,
    }),
  );

  const revoked = await revokeTenantSessions(tenantId);

  await recordAudit({
    action: 'tenant.suspended',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    before: auditSnapshot(tenant, AUDITED),
    after: { status: 'SUSPENDED', sessionsRevoked: revoked },
    reason,
  });

  await emitEvent('tenant.suspended', { tenantId, tenantName: updated.name, reason }, { tenantId }).catch(
    (error) => log.error({ err: error, tenantId }, 'tenant.suspended event failed'),
  );

  await sendSuspensionEmail({ tenant: updated, reason }).catch((error) =>
    log.error({ err: error, tenantId }, 'Suspension email failed'),
  );

  log.warn({ tenantId, slug: tenant.slug, reason, revoked }, 'Tenant suspended');
  return updated;
}

export async function reactivateTenant(tenantId, reason) {
  const tenant = await requireTenant(tenantId);
  assertTransition(tenant, 'ACTIVE');

  if (tenant.status === 'CHURNED') {
    const windowOpen = tenant.dataRetentionUntil && tenant.dataRetentionUntil.getTime() > Date.now();
    if (!windowOpen) {
      throw new InvalidStateError(
        'This workspace’s retention window has closed and its data has been removed. ' +
          'Create a new workspace instead.',
      );
    }
  }

  const updated = await runAsSystem('reactivate a workspace', () =>
    prisma.tenant.update({
      where: { id: tenantId },
      data: {
        status: 'ACTIVE',
        suspendedAt: null,
        suspendedReason: null,
        churnedAt: null,
        dataRetentionUntil: null,
      },
      include: TENANT_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'tenant.reactivated',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    before: auditSnapshot(tenant, AUDITED),
    after: { status: 'ACTIVE' },
    reason,
  });

  log.info({ tenantId, from: tenant.status, reason }, 'Tenant reactivated');
  return updated;
}

// -----------------------------------------------------------------------------
// Change plan (module 6.07)
// -----------------------------------------------------------------------------

/**
 * Move a tenant to a different plan.
 *
 * Kept here because this is where admin provisioning lives, but the money is
 * **not** computed here: Phase 8's `subscription.service.js` owns proration,
 * scheduling and the credit ledger. Two implementations of what a plan change
 * costs is exactly one too many.
 *
 * What this adds is the provisioning guard — a suspended or churned workspace
 * cannot change plan, whatever the billing rules would allow — and the customer
 * email, which is a provisioning concern rather than a billing one.
 */
export async function changePlan(tenantId, { planId, billingCycle, amountMinor, effective, reason }) {
  const tenant = await requireTenant(tenantId);

  if (tenant.status !== 'ACTIVE') {
    throw new InvalidStateError('Only an active workspace can change plan.', {
      status: tenant.status,
    });
  }

  const result = await changeSubscriptionPlan(tenantId, {
    planId,
    billingCycle,
    amountMinor,
    effective,
    reason,
  });

  /*
   * The *new* terms, not the subscription's — a scheduled downgrade has not
   * been applied yet, so the row still holds the old amount and the old plan.
   */
  const scheduled = result.effective === 'period_end';
  const target = scheduled ? result.subscription.pendingPlanId : result.subscription.planId;

  await sendPlanChangedEmail({
    tenant,
    plan: scheduled
      ? await runAsSystem('load the pending plan for the email', () =>
          prisma.plan.findUnique({ where: { id: target } }),
        )
      : result.subscription.plan,
    amountMinor: scheduled ? result.subscription.pendingAmountMinor : result.subscription.amountMinor,
    billingCycle: scheduled
      ? (result.subscription.pendingBillingCycle ?? result.subscription.billingCycle)
      : result.subscription.billingCycle,
    currency: result.subscription.currency,
    direction: result.proration?.direction ?? 'change',
    effectiveAt: scheduled ? result.effectiveAt : null,
  }).catch((error) => log.error({ err: error, tenantId }, 'Plan change email failed'));

  return result;
}

// -----------------------------------------------------------------------------
// Offboarding (module 6.08)
// -----------------------------------------------------------------------------

/**
 * Close an account.
 *
 * Data is **not** deleted here. It is marked for deletion after a retention
 * window, which exists for three reasons: the customer may change their mind,
 * they are entitled to an export, and we may need the records for a billing
 * dispute. Immediate deletion serves nobody and cannot be undone.
 */
export async function offboardTenant(tenantId, { reason, retentionDays }) {
  const tenant = await requireTenant(tenantId);
  assertTransition(tenant, 'CHURNED');

  const now = new Date();
  const retentionUntil = new Date(now.getTime() + retentionDays * 86_400_000);

  const updated = await runAsSystem('offboard a workspace', () =>
    prisma.$transaction(async (tx) => {
      await tx.subscription.updateMany({
        where: { tenantId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
        data: { status: 'CANCELLED', cancelledAt: now, cancelReason: reason },
      });

      // API keys stop working immediately — an integration left running against
      // a closed account would keep incurring model cost we can no longer bill.
      await tx.apiKey.updateMany({ where: { tenantId, revokedAt: null }, data: { revokedAt: now } });

      return tx.tenant.update({
        where: { id: tenantId },
        data: {
          status: 'CHURNED',
          churnedAt: now,
          dataRetentionUntil: retentionUntil,
        },
        include: TENANT_INCLUDE,
      });
    }),
  );

  const revoked = await revokeTenantSessions(tenantId);

  await recordAudit({
    action: 'tenant.offboarded',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    before: auditSnapshot(tenant, AUDITED),
    after: {
      status: 'CHURNED',
      dataRetentionUntil: retentionUntil,
      sessionsRevoked: revoked,
    },
    reason,
  });

  log.warn({ tenantId, slug: tenant.slug, retentionUntil, reason }, 'Tenant offboarded');
  return updated;
}

/**
 * Everything we hold about one tenant, as JSON.
 *
 * Offered at offboarding, but deliberately available at any time: a customer
 * asking "what do you have on us?" should not have to close their account to
 * find out.
 */
export async function exportTenantData(tenantId) {
  const tenant = await requireTenant(tenantId);

  const [users, agents, dataSources, conversations, invoices, tickets] = await runAsSystem(
    'export a tenant’s own data for them',
    () =>
      Promise.all([
        prisma.tenantUser.findMany({
          where: { tenantId },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            status: true,
            createdAt: true,
          },
        }),
        prisma.agent.findMany({ where: { tenantId } }),
        prisma.dataSource.findMany({ where: { tenantId } }),
        prisma.conversation.findMany({
          where: { tenantId },
          include: { messages: { orderBy: { createdAt: 'asc' } } },
          take: 10_000,
        }),
        prisma.invoice.findMany({ where: { tenantId }, include: { lineItems: true } }),
        prisma.supportTicket.findMany({ where: { tenantId }, include: { messages: true } }),
      ]),
  );

  await recordAudit({
    action: 'tenant.data_exported',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    after: {
      users: users.length,
      agents: agents.length,
      dataSources: dataSources.length,
      conversations: conversations.length,
    },
  });

  return {
    exportedAt: new Date().toISOString(),
    tenant: {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      createdAt: tenant.createdAt,
      activatedAt: tenant.activatedAt,
    },
    // Password hashes and API key hashes are excluded on purpose: they are
    // credentials, not the customer's data, and handing them over would be
    // handing over a way in.
    users,
    agents,
    dataSources,
    conversations,
    invoices,
    tickets,
  };
}

/**
 * Delete churned tenants whose retention window has closed.
 *
 * Separate from `offboardTenant` and idempotent, so it can run on a schedule
 * (Phase 8) — and so that the destructive half is never a side effect of the
 * reversible half.
 */
export async function runRetentionSweep({ now = new Date(), dryRun = false } = {}) {
  const due = await runAsSystem('find tenants past their retention window', () =>
    prisma.tenant.findMany({
      where: { status: 'CHURNED', dataRetentionUntil: { lt: now }, deletedAt: null },
      select: { id: true, slug: true, name: true, churnedAt: true },
    }),
  );

  if (dryRun) return { dryRun: true, wouldDelete: due.length, tenants: due };

  for (const tenant of due) {
    // Soft delete, not `DELETE FROM tenants`. Invoices and audit rows reference
    // this tenant, and destroying the row would make historical revenue and the
    // compliance trail unreadable. Cascade deletion of the *content* is the
    // Phase 30 hardening task, where it can be reviewed as a whole.
    await runAsSystem('retire a churned tenant', () =>
      prisma.tenant.update({ where: { id: tenant.id }, data: { deletedAt: now } }),
    );

    await recordAudit({
      action: 'tenant.retention_expired',
      entityType: 'Tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      after: { deletedAt: now },
      actor: { type: 'SYSTEM' },
    });

    log.warn({ tenantId: tenant.id, slug: tenant.slug }, 'Churned tenant retired after retention');
  }

  return { deleted: due.length, tenants: due };
}

// -----------------------------------------------------------------------------

async function revokeTenantSessions(tenantId) {
  const users = await runAsSystem('find the workspace’s users', () =>
    prisma.tenantUser.findMany({ where: { tenantId }, select: { id: true } }),
  );

  let revoked = 0;
  for (const user of users) revoked += await revokeAllSessions('TENANT_USER', user.id);
  return revoked;
}

async function requireTenant(id) {
  const tenant = await runAsSystem('load a tenant for provisioning', () =>
    prisma.tenant.findFirst({ where: { id, deletedAt: null } }),
  );
  if (!tenant) throw new NotFoundError('Tenant');
  return tenant;
}

export { STATUS_TRANSITIONS };
