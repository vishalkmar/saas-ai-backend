import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

/**
 * Subscription lifecycle emails (Phase 8, rewired in Phase 10).
 *
 * These used to build their own HTML. Now each is a **thin adapter**: work out
 * who the message goes to, gather the variables, and hand both to
 * `sendTemplatedEmail`. The copy lives in `config/email-templates.js` where an
 * admin can edit it, and the layout lives in one place instead of four.
 *
 * The functions stay because their callers should not have to know a template
 * key or assemble the right variables — that mapping is the job, and it is
 * exactly the part worth having a name for.
 */

const period = (cycle) => (cycle === 'YEARLY' ? 'year' : 'month');

export async function sendRenewalReminderEmail({ subscription, daysUntil }) {
  return sendTemplatedEmail({
    templateKey: 'subscription.renewal_reminder',
    to: await billingContact(subscription.tenantId),
    tenantId: subscription.tenantId,
    /*
     * Keyed on the subscription **and the period it is about**. Without the
     * period in the key, next month's reminder would be treated as a duplicate
     * of this month's and silently dropped.
     */
    idempotencyKey: `renewal:${subscription.id}:${isoDay(subscription.currentPeriodEnd)}`,
    data: {
      planName: subscription.plan?.name,
      amountMinor: subscription.amountMinor,
      currency: subscription.currency,
      period: period(subscription.billingCycle),
      renewsAt: subscription.currentPeriodEnd,
      daysUntil,
      billingUrl: `${env.APP_PUBLIC_URL}/app/billing`,
    },
  });
}

export async function sendTrialEndingEmail({ subscription, daysUntil }) {
  return sendTemplatedEmail({
    templateKey: 'subscription.trial_ending',
    to: await billingContact(subscription.tenantId),
    tenantId: subscription.tenantId,
    idempotencyKey: `trial-ending:${subscription.id}`,
    data: {
      planName: subscription.plan?.name,
      amountMinor: subscription.amountMinor,
      currency: subscription.currency,
      period: period(subscription.billingCycle),
      trialEndsAt: subscription.trialEndsAt,
      daysUntil,
      billingUrl: `${env.APP_PUBLIC_URL}/app/billing`,
    },
  });
}

export async function sendTrialStartedEmail({ tenant, plan, trialEndsAt }) {
  return sendTemplatedEmail({
    templateKey: 'subscription.trial_started',
    to: tenant.contactEmail,
    tenantId: tenant.id,
    idempotencyKey: `trial-started:${tenant.id}`,
    data: { planName: plan?.name, trialEndsAt, appUrl: `${env.APP_PUBLIC_URL}/app` },
  });
}

export async function sendCancellationEmail({ subscription, endsAt, immediate }) {
  return sendTemplatedEmail({
    templateKey: 'subscription.cancelled',
    to: await billingContact(subscription.tenantId),
    tenantId: subscription.tenantId,
    data: {
      planName: subscription.plan?.name,
      endsAt,
      immediate,
      billingUrl: `${env.APP_PUBLIC_URL}/app/billing`,
    },
  });
}

export async function sendSubscriptionEndedEmail({ subscription }) {
  return sendTemplatedEmail({
    templateKey: 'subscription.expired',
    to: await billingContact(subscription.tenantId),
    tenantId: subscription.tenantId,
    idempotencyKey: `ended:${subscription.id}`,
    data: {
      planName: subscription.plan?.name,
      billingUrl: `${env.APP_PUBLIC_URL}/app/billing`,
    },
  });
}

export async function sendWinBackEmail({ subscription }) {
  return sendTemplatedEmail({
    templateKey: 'subscription.win_back',
    to: await billingContact(subscription.tenantId),
    tenantId: subscription.tenantId,
    // One win-back, ever. The idempotency key enforces what the campaign job's
    // audit check intends, so a bug in that check cannot produce a second one.
    idempotencyKey: `win-back:${subscription.id}`,
    data: {
      tenantName: subscription.tenant?.name,
      billingUrl: `${env.APP_PUBLIC_URL}/app/billing`,
    },
  });
}

/** The owner if there is one, the workspace contact otherwise. */
async function billingContact(tenantId) {
  const tenant = await runAsSystem('find the billing contact', () =>
    prisma.tenant.findUnique({
      where: { id: tenantId },
      include: { ownerUser: { select: { email: true } } },
    }),
  );
  return tenant?.ownerUser?.email ?? tenant?.contactEmail ?? null;
}

const isoDay = (value) => (value ? new Date(value).toISOString().slice(0, 10) : 'none');
