import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

const log = createLogger('tenant-notification');

/**
 * Lifecycle emails for a customer account (modules 6.04, 6.09; rewired in
 * Phase 10).
 *
 * The markup now lives in the template manager. What stays here is **who hears
 * about what**, which is a business rule and not something to edit in a
 * template: Finance needs to raise the setup invoice, Support needs to know a
 * customer exists before that customer's first ticket arrives.
 */

/**
 * "Your account is ready" — the email that hands over the keys.
 *
 * Carries a **set-password link, never a password**. Emailing a credential
 * means it lives in an inbox forever and that we knew it once; a single-use
 * link means neither is true.
 */
export async function sendAccountActivatedEmail({ tenant, owner, plan, link }) {
  const result = await sendTemplatedEmail({
    templateKey: 'account.welcome',
    to: owner.email,
    tenantId: tenant.id,
    // One invite per owner. Re-running activation must not send a second link
    // that invalidates the first one they are holding.
    idempotencyKey: `welcome:${owner.id}`,
    data: {
      firstName: owner.firstName,
      tenantName: tenant.name,
      planName: plan.name,
      inviteUrl: link,
      expiryHours: 24 * 14,
    },
  });

  log.info({ tenantId: tenant.id, status: result.status }, 'Account-activated email dispatched');
  return result;
}

/**
 * Tell the team a workspace went live.
 *
 * Finance and Support both need this, and Super Admin gets it because they are
 * the ones asked when something goes wrong on day one.
 */
export async function sendInternalActivationNotice({ tenant, plan, contract, owner }) {
  const recipients = await runAsSystem('find staff to notify about an activation', () =>
    prisma.adminStaff.findMany({
      where: {
        role: { in: ['FINANCE_ADMIN', 'SUPPORT_AGENT', 'SUPER_ADMIN'] },
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: { email: true },
    }),
  );

  if (recipients.length === 0) return null;

  /*
   * One send per recipient, not one send to a list.
   *
   * A single message with five people in `to` exposes the whole internal
   * distribution list in the header of every copy, and makes the EmailLog a
   * single row that cannot say which of them bounced.
   */
  const results = [];
  for (const staff of recipients) {
    results.push(
      await sendTemplatedEmail({
        templateKey: 'account.activated_internal',
        to: staff.email,
        tenantId: tenant.id,
        idempotencyKey: `activated-internal:${tenant.id}:${staff.email}`,
        data: {
          tenantName: tenant.name,
          planName: plan.name,
          amountMinor: contract?.recurringAmountMinor ?? 0,
          currency: contract?.currency ?? 'INR',
          period: contract?.billingCycle === 'YEARLY' ? 'year' : 'month',
          ownerEmail: owner.email,
          tenantUrl: `${env.APP_PUBLIC_URL}/admin/customers/${tenant.id}`,
        },
      }),
    );
  }

  return results;
}

/** Suspension is not a surprise anyone should discover by failing to log in. */
export async function sendSuspensionEmail({ tenant, reason }) {
  if (!tenant.ownerUser?.email) return null;

  return sendTemplatedEmail({
    templateKey: 'account.suspended',
    to: tenant.ownerUser.email,
    tenantId: tenant.id,
    data: {
      firstName: tenant.ownerUser.firstName,
      tenantName: tenant.name,
      reason,
    },
  });
}

/**
 * Confirm a plan change.
 *
 * Takes the *new* terms explicitly rather than reading them off the
 * subscription, because a scheduled downgrade has not been applied yet — the
 * subscription row still holds the old amount, and an email saying "you are now
 * on Starter" when they are still on Growth until the 31st is worse than no
 * email at all.
 *
 * @param {object} params
 * @param {object} params.tenant
 * @param {object} params.plan            the plan they are moving to
 * @param {number} params.amountMinor     what they will pay under it
 * @param {'MONTHLY'|'YEARLY'} params.billingCycle
 * @param {string} [params.currency]
 * @param {'upgrade'|'downgrade'|'change'} params.direction
 * @param {Date|null} [params.effectiveAt]  set when the change is deferred
 */
export async function sendPlanChangedEmail({
  tenant,
  plan,
  amountMinor,
  billingCycle,
  currency = 'INR',
  direction,
  effectiveAt = null,
}) {
  const owner = await runAsSystem('find the workspace owner', () =>
    prisma.tenantUser.findFirst({ where: { id: tenant.ownerUserId ?? '' } }),
  );
  if (!owner) return null;

  return sendTemplatedEmail({
    templateKey: 'subscription.plan_changed',
    to: owner.email,
    tenantId: tenant.id,
    data: {
      firstName: owner.firstName,
      planName: plan?.name,
      amountMinor,
      currency,
      period: billingCycle === 'YEARLY' ? 'year' : 'month',
      // Only set for a deferred change. The template branches on it, which is
      // what keeps "you are now on X" from going out before it is true.
      effectiveAt,
      direction,
      billingUrl: `${env.APP_PUBLIC_URL}/app/billing`,
    },
  });
}
