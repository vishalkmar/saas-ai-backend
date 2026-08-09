import { env } from '../config/env.js';
import { addDays, daysBetween, periodEndFor, prorateChange, unusedValue } from '../lib/billing-period.js';
import { InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { emitEvent } from './notification.service.js';
import { applyCreditToInvoice, getCreditBalance, grantCredit } from './credit.service.js';
import { createInvoice } from './invoice.service.js';
import {
  sendCancellationEmail,
  sendRenewalReminderEmail,
  sendSubscriptionEndedEmail,
  sendTrialEndingEmail,
  sendWinBackEmail,
} from './subscription-notification.service.js';

const log = createLogger('subscription');

/**
 * The subscription state machine (Phase 8).
 *
 * ```
 *                  ┌──────────┐  trial ends, paid  ┌────────┐
 *   activate ─────►│ TRIALING │───────────────────►│ ACTIVE │◄──── payment succeeds
 *        │         └────┬─────┘                    └───┬────┘          ▲
 *        │              │ trial ends, unpaid           │ charge fails  │
 *        │              └──────────────┬───────────────┘               │
 *        │                             ▼                               │
 *        │                       ┌──────────┐  attempt 3   ┌───────┐   │
 *        └──────────────────────►│ PAST_DUE │─────────────►│ GRACE │───┘
 *          (never trials)        └────┬─────┘              └───┬───┘
 *                                     │                        │ grace expires
 *                                     │                        ▼
 *                                     │                  (tenant SUSPENDED,
 *                                     │                   subscription PAST_DUE)
 *                                     ▼
 *          cancel ──► CANCELLED ──► period ends ──► EXPIRED
 * ```
 *
 * Three properties hold everywhere in here:
 *
 * 1. **Entitlement always comes from `planVersionId`.** A pending change never
 *    touches it, so a scheduled downgrade cannot take features away early.
 * 2. **Cancelling is not the same as ending.** `cancelledAt` records the
 *    request; `endedAt` records the last day of service. They differ by the
 *    whole remaining period, and conflating them is how customers lose access
 *    they have already paid for.
 * 3. **Nothing here suspends a tenant.** That stays in the dunning sweep, where
 *    Phase 7 put it, for one code path and one audit shape.
 */

/**
 * Statuses that count as a **paying** subscription. Used for MRR and for the
 * health buckets, where a customer on their way out should not be counted as
 * forward revenue.
 */
const LIVE_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'];

/**
 * Statuses that are still **serving** the customer.
 *
 * CANCELLED belongs here and not in `LIVE_STATUSES`: they have cancelled, so
 * they are not future revenue, but they have paid to the end of the period and
 * the service is still theirs. Leaving CANCELLED out of this list is what makes
 * a customer's own subscription vanish from their billing page the moment they
 * cancel — including the button to undo it.
 */
const SERVING_STATUSES = [...LIVE_STATUSES, 'CANCELLED'];

/**
 * Transitions the lifecycle permits. Anything not listed is refused, so an
 * unexpected state change fails loudly rather than corrupting a billing record.
 */
const STATUS_TRANSITIONS = {
  TRIALING: ['ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED'],
  ACTIVE: ['PAST_DUE', 'GRACE', 'PAUSED', 'CANCELLED', 'EXPIRED'],
  PAST_DUE: ['ACTIVE', 'GRACE', 'CANCELLED', 'EXPIRED'],
  GRACE: ['ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED'],
  PAUSED: ['ACTIVE', 'CANCELLED', 'EXPIRED'],
  CANCELLED: ['ACTIVE', 'EXPIRED'],
  EXPIRED: [],
};

function assertTransition(subscription, next) {
  const allowed = STATUS_TRANSITIONS[subscription.status] ?? [];
  if (!allowed.includes(next)) {
    throw new InvalidStateError(`A ${subscription.status} subscription cannot become ${next}.`, {
      from: subscription.status,
      to: next,
      allowed,
    });
  }
}

/**
 * The one live subscription for a tenant.
 *
 * @param {string} tenantId
 * @param {object} [options]
 * @param {boolean} [options.required]
 */
export async function getLiveSubscription(tenantId, { required = true } = {}) {
  const subscription = await runAsSystem('load the live subscription', () =>
    prisma.subscription.findFirst({
      // `endedAt: null` is what excludes a cancellation that has already run
      // its course — status alone would keep serving an expired customer.
      where: { tenantId, status: { in: SERVING_STATUSES }, endedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        plan: true,
        planVersion: true,
        tenant: { select: { id: true, slug: true, name: true, status: true, contactEmail: true } },
      },
    }),
  );

  if (!subscription && required) {
    throw new NotFoundError('This workspace has no active subscription.');
  }
  return subscription;
}

// =============================================================================
//  Trials (module 8.03)
// =============================================================================

/**
 * The terms a new subscription starts on.
 *
 * Called by activation, which is why it is a pure calculation rather than a
 * write: activation already runs inside a transaction that creates the owner,
 * the agent and the tenant together, and a trial is one more field on the row
 * it was going to create anyway.
 *
 * A trial only starts when the plan grants one **and** the contract does not
 * already charge for the first period. A customer who has signed and paid a
 * recurring amount is not on trial, whatever the plan's list terms say.
 *
 * @param {object} params
 * @param {{trialDays: number}} params.planVersion
 * @param {{billingCycle: string, recurringAmountMinor: number, trialDays?: number|null}} params.contract
 * @param {Date} params.now
 */
export function openingTerms({ planVersion, contract, now }) {
  const trialDays = contract.trialDays ?? planVersion.trialDays ?? 0;

  if (trialDays <= 0) {
    return {
      status: 'ACTIVE',
      trialEndsAt: null,
      currentPeriodStart: now,
      currentPeriodEnd: periodEndFor(now, contract.billingCycle),
    };
  }

  const trialEndsAt = addDays(now, trialDays);

  return {
    status: 'TRIALING',
    trialEndsAt,
    // The first paid period starts when the trial ends, not when the trial
    // starts — otherwise the customer is billed for days they were given free.
    currentPeriodStart: trialEndsAt,
    currentPeriodEnd: periodEndFor(trialEndsAt, contract.billingCycle),
  };
}

/**
 * Convert one trial to a paying subscription.
 *
 * Raises the first real invoice and moves the subscription to ACTIVE. The
 * invoice is raised **whether or not payment succeeds** — it is the record of
 * what is owed, and the dunning sequence from Phase 7 takes over from there if
 * the charge never lands.
 *
 * @param {string} subscriptionId
 * @param {object} [options]
 * @param {Date} [options.now]
 */
export async function convertTrial(subscriptionId, { now = new Date() } = {}) {
  const subscription = await loadSubscription(subscriptionId);

  if (subscription.status !== 'TRIALING') {
    throw new InvalidStateError('Only a trialing subscription can be converted.', {
      status: subscription.status,
    });
  }

  // A cancelled trial converts to nothing — it simply ends.
  if (subscription.cancelAtPeriodEnd) {
    return endSubscription(subscriptionId, { reason: 'Trial ended without conversion', now });
  }

  const periodStart = subscription.currentPeriodStart;
  const periodEnd = subscription.currentPeriodEnd;

  const invoice = await createInvoice({
    tenantId: subscription.tenantId,
    subscriptionId: subscription.id,
    type: 'SUBSCRIPTION',
    currency: subscription.currency,
    periodStart,
    periodEnd,
    dueAt: addDays(now, env.TRIAL_GRACE_DAYS + 7),
    lineItems: [
      {
        description: `${subscription.plan.name} — first ${
          subscription.billingCycle === 'YEARLY' ? 'year' : 'month'
        } after trial`,
        unitAmountMinor: subscription.amountMinor,
      },
    ],
  });

  await applyCreditToInvoice(invoice);

  const updated = await runAsSystem('convert a trial', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: { status: 'ACTIVE', trialConvertedAt: now },
      include: { plan: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'subscription.trial_converted',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId: subscription.tenantId,
    before: { status: 'TRIALING', trialEndsAt: subscription.trialEndsAt },
    after: { status: 'ACTIVE', invoiceNumber: invoice.number, amountMinor: invoice.totalMinor },
    actor: { type: 'SYSTEM' },
  });

  log.info(
    { subscriptionId, tenant: subscription.tenant.slug, invoice: invoice.number },
    'Trial converted to paid',
  );

  return { subscription: updated, invoice };
}

// =============================================================================
//  Plan changes and proration (module 8.02)
// =============================================================================

/**
 * Change plan mid-cycle.
 *
 * ## Why the two directions are not symmetric
 *
 * **An upgrade takes effect now.** The customer asked for more, gets it
 * immediately, and is invoiced for the difference over the days remaining. They
 * are never charged for the part of the old plan they already used, and never
 * charged twice for the same days.
 *
 * **A downgrade takes effect at the end of the period.** They keep what they
 * have already paid for until it runs out, and the cheaper terms start with the
 * next period. This is the standard across the industry, and for a good reason:
 * an immediate downgrade means taking features away that are already paid for
 * *and* owing money back. Deferring is both fairer and simpler.
 *
 * `effective: 'immediate'` forces a downgrade through anyway — support
 * sometimes needs it — and issues a credit note for the unused value rather
 * than pretending the money does not exist.
 *
 * @param {string} tenantId
 * @param {object} params
 * @param {string} params.planId
 * @param {'MONTHLY'|'YEARLY'} [params.billingCycle]
 * @param {number} [params.amountMinor]   negotiated override
 * @param {'auto'|'immediate'|'period_end'} [params.effective]
 * @param {string} [params.reason]
 * @param {Date} [params.now]
 */
export async function changePlan(
  tenantId,
  { planId, billingCycle, amountMinor, effective = 'auto', reason, now = new Date() },
) {
  const subscription = await getLiveSubscription(tenantId);

  if (subscription.status === 'CANCELLED') {
    // Changing the plan on a subscription that is ending would park terms that
    // never take effect. Undo the cancellation first — that is a real choice
    // somebody should make deliberately.
    throw new InvalidStateError('This subscription is cancelled. Resume it before changing plan.', {
      endsAt: subscription.currentPeriodEnd,
    });
  }

  if (subscription.status === 'TRIALING') {
    // Nothing has been paid, so there is nothing to prorate — the trial simply
    // continues on the new plan.
    return switchTrialPlan(subscription, { planId, billingCycle, amountMinor, reason });
  }

  const { plan, planVersion } = await loadCurrentPlanVersion(planId);
  const cycle = billingCycle ?? subscription.billingCycle;
  const listPrice = cycle === 'YEARLY' ? planVersion.yearlyPriceMinor : planVersion.monthlyPriceMinor;
  const nextAmountMinor = amountMinor ?? listPrice;

  if (
    subscription.planId === plan.id &&
    subscription.billingCycle === cycle &&
    subscription.amountMinor === nextAmountMinor
  ) {
    throw new InvalidStateError('This workspace is already on those terms.');
  }

  const proration = prorateChange({
    currentAmountMinor: subscription.amountMinor,
    nextAmountMinor,
    periodStart: subscription.currentPeriodStart,
    periodEnd: subscription.currentPeriodEnd,
    at: now,
  });

  const applyNow = effective === 'immediate' || (effective === 'auto' && proration.direction === 'upgrade');

  return applyNow
    ? applyImmediately({ subscription, plan, planVersion, cycle, nextAmountMinor, proration, reason, now })
    : scheduleForPeriodEnd({ subscription, plan, planVersion, cycle, nextAmountMinor, proration, reason });
}

async function applyImmediately({
  subscription,
  plan,
  planVersion,
  cycle,
  nextAmountMinor,
  proration,
  reason,
  now,
}) {
  let invoice = null;
  let creditNote = null;

  if (proration.netMinor > 0) {
    // An upgrade. One invoice showing both halves, because a customer looking
    // at "₹1,200" wants to see where it came from — a single net line is
    // arithmetic they cannot check.
    invoice = await createInvoice({
      tenantId: subscription.tenantId,
      subscriptionId: subscription.id,
      type: 'ONE_OFF',
      currency: subscription.currency,
      periodStart: now,
      periodEnd: subscription.currentPeriodEnd,
      notes: `Plan change: ${subscription.plan.name} → ${plan.name}, ${proration.daysRemaining} of ${proration.daysTotal} days remaining`,
      lineItems: [
        {
          description: `${plan.name} — ${proration.daysRemaining} days remaining`,
          unitAmountMinor: proration.chargeMinor,
        },
        {
          description: `Unused ${subscription.plan.name} — ${proration.daysRemaining} days credited`,
          unitAmountMinor: -proration.creditMinor,
        },
      ],
    });

    /*
     * Merged back in, not discarded. `createInvoice` returned the invoice as it
     * was *before* any credit was spent on it, so returning that object would
     * report an OPEN invoice the customer has in fact already paid.
     */
    const applied = await applyCreditToInvoice(invoice);
    if (applied) {
      invoice = {
        ...invoice,
        status: applied.invoice.status,
        amountPaidMinor: applied.invoice.amountPaidMinor,
        paidAt: applied.invoice.paidAt,
      };
    }
  } else if (proration.netMinor < 0) {
    // A forced immediate downgrade. We owe them the difference; it becomes
    // credit against the next invoice rather than a refund, because the money
    // is going straight back out to us next period anyway.
    const owedMinor = -proration.netMinor;

    creditNote = await createInvoice({
      tenantId: subscription.tenantId,
      subscriptionId: subscription.id,
      type: 'CREDIT_NOTE',
      currency: subscription.currency,
      periodStart: now,
      periodEnd: subscription.currentPeriodEnd,
      notes: `Immediate downgrade: ${subscription.plan.name} → ${plan.name}`,
      lineItems: [
        {
          description: `Unused ${subscription.plan.name} — ${proration.daysRemaining} of ${proration.daysTotal} days`,
          unitAmountMinor: owedMinor,
        },
      ],
    });

    await grantCredit({
      tenantId: subscription.tenantId,
      amountMinor: creditNote.totalMinor,
      reason: `Immediate downgrade to ${plan.name}`,
      invoiceId: creditNote.id,
      subscriptionId: subscription.id,
      createdById: getContext()?.actorId ?? null,
    });
  }

  const updated = await runAsSystem('apply a plan change', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        planId: plan.id,
        planVersionId: planVersion.id,
        billingCycle: cycle,
        amountMinor: nextAmountMinor,
        // Any scheduled change is superseded by an immediate one.
        pendingPlanId: null,
        pendingPlanVersionId: null,
        pendingBillingCycle: null,
        pendingAmountMinor: null,
        pendingChangeAt: null,
      },
      include: { plan: true, planVersion: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'tenant.plan_changed',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId: subscription.tenantId,
    before: {
      planKey: subscription.plan.key,
      planVersion: subscription.planVersion.version,
      amountMinor: subscription.amountMinor,
      billingCycle: subscription.billingCycle,
    },
    after: {
      planKey: plan.key,
      planVersion: planVersion.version,
      amountMinor: nextAmountMinor,
      billingCycle: cycle,
      direction: proration.direction,
      effective: 'immediate',
      proration,
      invoiceNumber: invoice?.number ?? creditNote?.number ?? null,
    },
    reason,
  });

  log.info(
    {
      tenantId: subscription.tenantId,
      from: subscription.plan.key,
      to: plan.key,
      direction: proration.direction,
      netMinor: proration.netMinor,
    },
    'Plan changed immediately',
  );

  return { subscription: updated, effective: 'immediate', proration, invoice, creditNote };
}

async function scheduleForPeriodEnd({
  subscription,
  plan,
  planVersion,
  cycle,
  nextAmountMinor,
  proration,
  reason,
}) {
  const updated = await runAsSystem('schedule a plan change', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        // `planVersionId` is deliberately untouched: entitlement must not change
        // until the customer has had the period they paid for.
        pendingPlanId: plan.id,
        pendingPlanVersionId: planVersion.id,
        pendingBillingCycle: cycle,
        pendingAmountMinor: nextAmountMinor,
        pendingChangeAt: subscription.currentPeriodEnd,
      },
      include: { plan: true, planVersion: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'tenant.plan_change_scheduled',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId: subscription.tenantId,
    before: { planKey: subscription.plan.key, amountMinor: subscription.amountMinor },
    after: {
      planKey: plan.key,
      planVersion: planVersion.version,
      amountMinor: nextAmountMinor,
      billingCycle: cycle,
      direction: proration.direction,
      effective: 'period_end',
      effectiveAt: subscription.currentPeriodEnd,
      proration,
    },
    reason,
  });

  log.info(
    {
      tenantId: subscription.tenantId,
      to: plan.key,
      effectiveAt: subscription.currentPeriodEnd,
    },
    'Plan change scheduled for period end',
  );

  return {
    subscription: updated,
    effective: 'period_end',
    effectiveAt: subscription.currentPeriodEnd,
    proration,
  };
}

/** A trial has paid nothing, so switching plans is just a field update. */
async function switchTrialPlan(subscription, { planId, billingCycle, amountMinor, reason }) {
  const { plan, planVersion } = await loadCurrentPlanVersion(planId);
  const cycle = billingCycle ?? subscription.billingCycle;
  const listPrice = cycle === 'YEARLY' ? planVersion.yearlyPriceMinor : planVersion.monthlyPriceMinor;

  const updated = await runAsSystem('switch a trialing subscription’s plan', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        planId: plan.id,
        planVersionId: planVersion.id,
        billingCycle: cycle,
        amountMinor: amountMinor ?? listPrice,
      },
      include: { plan: true, planVersion: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'tenant.plan_changed',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId: subscription.tenantId,
    before: { planKey: subscription.plan.key, status: 'TRIALING' },
    after: { planKey: plan.key, amountMinor: updated.amountMinor, effective: 'immediate' },
    reason,
  });

  return {
    subscription: updated,
    effective: 'immediate',
    proration: null,
    invoice: null,
    creditNote: null,
  };
}

/** Apply a scheduled change. Called by the renewal job at the period boundary. */
export async function applyPendingChange(subscriptionId) {
  const subscription = await loadSubscription(subscriptionId);
  if (!subscription.pendingPlanId) return null;

  const updated = await runAsSystem('apply a scheduled plan change', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        planId: subscription.pendingPlanId,
        planVersionId: subscription.pendingPlanVersionId,
        billingCycle: subscription.pendingBillingCycle ?? subscription.billingCycle,
        amountMinor: subscription.pendingAmountMinor ?? subscription.amountMinor,
        pendingPlanId: null,
        pendingPlanVersionId: null,
        pendingBillingCycle: null,
        pendingAmountMinor: null,
        pendingChangeAt: null,
      },
      include: { plan: true, planVersion: true },
    }),
  );

  await recordAudit({
    action: 'subscription.pending_change_applied',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId: subscription.tenantId,
    before: { planKey: subscription.plan.key, amountMinor: subscription.amountMinor },
    after: { planKey: updated.plan.key, amountMinor: updated.amountMinor },
    actor: { type: 'SYSTEM' },
  });

  log.info(
    { subscriptionId, to: updated.plan.key, amountMinor: updated.amountMinor },
    'Scheduled plan change applied',
  );

  return updated;
}

// =============================================================================
//  Cancellation (module 8.05)
// =============================================================================

/**
 * Cancel a subscription.
 *
 * ## Why the default is not immediate
 *
 * They have paid to the end of the period. Cutting access the moment they click
 * cancel takes back something already bought, turns a quiet departure into a
 * complaint, and removes every remaining day in which they might change their
 * mind. So the default marks the subscription CANCELLED, keeps it working until
 * `currentPeriodEnd`, and lets the sweep end it.
 *
 * `immediate: true` exists for the cases that need it — a customer who wants
 * out today, or an account being closed for cause. It ends service now and,
 * because they *have* paid for days they will not get, issues credit for the
 * unused remainder.
 *
 * @param {string} tenantId
 * @param {object} params
 * @param {string} params.reason
 * @param {string} [params.feedback]  free text from the cancellation form
 * @param {boolean} [params.immediate]
 * @param {Date} [params.now]
 */
export async function cancelSubscription(
  tenantId,
  { reason, feedback, immediate = false, now = new Date() },
) {
  const subscription = await getLiveSubscription(tenantId);

  if (subscription.cancelAtPeriodEnd && !immediate) {
    throw new InvalidStateError('This subscription is already scheduled to cancel.', {
      endsAt: subscription.currentPeriodEnd,
    });
  }

  /*
   * A scheduled cancellation being escalated to immediate is CANCELLED →
   * CANCELLED, which the transition table rightly refuses in general. It is
   * allowed here because it is a real thing support does: the customer said
   * "actually, cut it off today".
   */
  if (subscription.status !== 'CANCELLED') assertTransition(subscription, 'CANCELLED');

  const endsAt = immediate ? now : subscription.currentPeriodEnd;
  let creditNote = null;

  if (immediate && subscription.status !== 'TRIALING') {
    const unused = unusedValue({
      amountMinor: subscription.amountMinor,
      periodStart: subscription.currentPeriodStart,
      periodEnd: subscription.currentPeriodEnd,
      at: now,
    });

    if (unused.amountMinor > 0) {
      creditNote = await createInvoice({
        tenantId: subscription.tenantId,
        subscriptionId: subscription.id,
        type: 'CREDIT_NOTE',
        currency: subscription.currency,
        periodStart: now,
        periodEnd: subscription.currentPeriodEnd,
        notes: `Immediate cancellation — ${unused.daysRemaining} of ${unused.daysTotal} days unused`,
        lineItems: [
          {
            description: `Unused ${subscription.plan.name} — ${unused.daysRemaining} days`,
            unitAmountMinor: unused.amountMinor,
          },
        ],
      });

      await grantCredit({
        tenantId: subscription.tenantId,
        amountMinor: creditNote.totalMinor,
        reason: 'Immediate cancellation — unused period',
        invoiceId: creditNote.id,
        subscriptionId: subscription.id,
        createdById: getContext()?.actorId ?? null,
      });
    }
  }

  const updated = await runAsSystem('cancel a subscription', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        status: 'CANCELLED',
        cancelAtPeriodEnd: !immediate,
        cancelledAt: now,
        cancelReason: [reason, feedback].filter(Boolean).join(' — ').slice(0, 500),
        endedAt: immediate ? now : null,
        // A pending change is meaningless on a subscription that is ending.
        pendingPlanId: null,
        pendingPlanVersionId: null,
        pendingBillingCycle: null,
        pendingAmountMinor: null,
        pendingChangeAt: null,
      },
      include: { plan: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'subscription.cancelled',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId,
    before: { status: subscription.status, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd },
    after: { status: 'CANCELLED', immediate, endsAt, creditNote: creditNote?.number ?? null },
    reason: feedback ? `${reason} — ${feedback}` : reason,
  });

  await emitEvent(
    'subscription.cancelled',
    {
      tenantId,
      tenantName: updated.tenant?.name ?? null,
      planName: updated.plan?.name ?? null,
      endsAt,
      reason,
    },
    { tenantId },
  ).catch((error) => log.error({ err: error, tenantId }, 'subscription.cancelled event failed'));

  await sendCancellationEmail({ subscription: updated, endsAt, immediate }).catch((error) =>
    log.error({ err: error, tenantId }, 'Cancellation email failed'),
  );

  log.warn({ tenantId, plan: updated.plan.key, immediate, endsAt, reason }, 'Subscription cancelled');

  return { subscription: updated, endsAt, immediate, creditNote };
}

/**
 * Undo a cancellation that has not taken effect yet.
 *
 * The whole point of cancelling at period end is the window it leaves for
 * exactly this. It is only possible while `endedAt` is still null — once
 * service has actually stopped, coming back is a new subscription.
 */
export async function resumeSubscription(tenantId, { reason, now = new Date() } = {}) {
  const subscription = await runAsSystem('load a cancelled subscription', () =>
    prisma.subscription.findFirst({
      where: { tenantId, status: 'CANCELLED', endedAt: null },
      orderBy: { cancelledAt: 'desc' },
      include: { plan: true, tenant: true },
    }),
  );

  if (!subscription) {
    throw new NotFoundError('There is no cancellation to undo.');
  }

  if (subscription.currentPeriodEnd < now) {
    throw new InvalidStateError(
      'This subscription has already run out. Starting again needs a new subscription.',
      { endedAt: subscription.currentPeriodEnd },
    );
  }

  const updated = await runAsSystem('resume a subscription', () =>
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        // Back to where it was. A subscription that was in dunning when it was
        // cancelled resumes as ACTIVE with the counter cleared — if the debt is
        // still outstanding the next sweep will find it again on its own.
        status: subscription.trialEndsAt && subscription.trialEndsAt > now ? 'TRIALING' : 'ACTIVE',
        cancelAtPeriodEnd: false,
        cancelledAt: null,
        cancelReason: null,
        endedAt: null,
      },
      include: { plan: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'subscription.resumed',
    entityType: 'Subscription',
    entityId: subscription.id,
    tenantId,
    before: { status: 'CANCELLED', cancelledAt: subscription.cancelledAt },
    after: { status: updated.status },
    reason,
  });

  log.info({ tenantId, plan: updated.plan.key }, 'Cancellation undone');
  return updated;
}

/** End a subscription for good. The terminal transition. */
export async function endSubscription(subscriptionId, { reason, now = new Date() } = {}) {
  const subscription = await loadSubscription(subscriptionId);
  if (subscription.status === 'EXPIRED') return subscription;

  assertTransition(subscription, 'EXPIRED');

  const updated = await runAsSystem('end a subscription', () =>
    prisma.subscription.update({
      where: { id: subscriptionId },
      data: { status: 'EXPIRED', endedAt: now, cancelReason: subscription.cancelReason ?? reason },
      include: { plan: true, tenant: true },
    }),
  );

  await recordAudit({
    action: 'subscription.expired',
    entityType: 'Subscription',
    entityId: subscriptionId,
    tenantId: subscription.tenantId,
    before: { status: subscription.status },
    after: { status: 'EXPIRED', endedAt: now },
    reason,
    actor: { type: 'SYSTEM' },
  });

  await sendSubscriptionEndedEmail({ subscription: updated }).catch((error) =>
    log.error({ err: error, subscriptionId }, 'Subscription-ended email failed'),
  );

  log.warn({ subscriptionId, tenant: updated.tenant.slug, reason }, 'Subscription ended');
  return updated;
}

// =============================================================================
//  Scheduled jobs (modules 8.01, 8.03, 8.04, 8.07)
// =============================================================================

/**
 * Convert trials that have run out, and end the ones nobody wanted.
 *
 * Runs hourly rather than daily: a trial that ends at 09:00 should not give
 * fifteen more free hours because the daily job runs at midnight.
 */
export async function runTrialExpiry({ now = new Date(), dryRun = false } = {}) {
  const due = await runAsSystem('find trials that have ended', () =>
    prisma.subscription.findMany({
      where: { status: 'TRIALING', trialEndsAt: { lte: now } },
      include: { tenant: { select: { slug: true, status: true } } },
    }),
  );

  // A suspended or churned tenant does not get billed for a trial ending.
  const billable = due.filter((s) => s.tenant.status === 'ACTIVE');

  if (dryRun) {
    return {
      dryRun: true,
      wouldConvert: billable.filter((s) => !s.cancelAtPeriodEnd).length,
      wouldEnd: billable.filter((s) => s.cancelAtPeriodEnd).length,
      skippedInactive: due.length - billable.length,
    };
  }

  const converted = [];
  const ended = [];

  for (const subscription of billable) {
    try {
      const result = await convertTrial(subscription.id, { now });
      if (result.invoice) converted.push(subscription.tenant.slug);
      else ended.push(subscription.tenant.slug);
    } catch (error) {
      // One tenant's failure must not stop the rest of the run.
      log.error({ err: error, subscriptionId: subscription.id }, 'Trial conversion failed');
    }
  }

  return { converted: converted.length, ended: ended.length, tenants: { converted, ended } };
}

/**
 * End subscriptions whose cancellation has come due.
 *
 * The tenant is **not** offboarded here. Losing a subscription and losing an
 * account are different events with different retention rules, and an admin
 * decides the second one — see `offboardTenant`.
 */
export async function runCancellationSweep({ now = new Date(), dryRun = false } = {}) {
  const due = await runAsSystem('find cancellations that have come due', () =>
    prisma.subscription.findMany({
      where: {
        status: 'CANCELLED',
        cancelAtPeriodEnd: true,
        endedAt: null,
        currentPeriodEnd: { lte: now },
      },
      include: { tenant: { select: { slug: true } } },
    }),
  );

  if (dryRun) {
    return { dryRun: true, wouldEnd: due.length, tenants: due.map((s) => s.tenant.slug) };
  }

  const ended = [];
  for (const subscription of due) {
    try {
      await endSubscription(subscription.id, { reason: 'Cancellation period ended', now });
      ended.push(subscription.tenant.slug);
    } catch (error) {
      log.error({ err: error, subscriptionId: subscription.id }, 'Ending a subscription failed');
    }
  }

  return { ended: ended.length, tenants: ended };
}

/**
 * Warn about what is about to happen (module 8.07).
 *
 * Two reminders, one job: renewals `RENEWAL_REMINDER_DAYS` out and trials
 * `TRIAL_REMINDER_DAYS` out. Both are guarded by a `*ReminderSentAt` column
 * rather than by the date window alone — a window is not idempotent, and a job
 * that runs twice must not email the customer twice.
 */
export async function runRenewalReminders({ now = new Date(), dryRun = false } = {}) {
  const renewalCutoff = addDays(now, env.RENEWAL_REMINDER_DAYS);
  const trialCutoff = addDays(now, env.TRIAL_REMINDER_DAYS);

  const renewals = await runAsSystem('find upcoming renewals', () =>
    prisma.subscription.findMany({
      where: {
        status: { in: ['ACTIVE', 'PAST_DUE'] },
        cancelAtPeriodEnd: false,
        currentPeriodEnd: { gt: now, lte: renewalCutoff },
        OR: [
          { renewalReminderSentAt: null },
          // Re-armed once the period rolls forward, so next period's reminder
          // is not suppressed by this period's.
          { renewalReminderSentAt: { lt: addDays(now, -env.RENEWAL_REMINDER_DAYS) } },
        ],
      },
      include: { plan: true, tenant: { select: { slug: true, name: true, status: true } } },
    }),
  );

  const trials = await runAsSystem('find trials about to end', () =>
    prisma.subscription.findMany({
      where: {
        status: 'TRIALING',
        cancelAtPeriodEnd: false,
        trialEndsAt: { gt: now, lte: trialCutoff },
        trialReminderSentAt: null,
      },
      include: { plan: true, tenant: { select: { slug: true, name: true, status: true } } },
    }),
  );

  const active = (list) => list.filter((s) => s.tenant.status === 'ACTIVE');
  const dueRenewals = active(renewals);
  const dueTrials = active(trials);

  if (dryRun) {
    return { dryRun: true, wouldRemind: { renewals: dueRenewals.length, trials: dueTrials.length } };
  }

  let renewalsSent = 0;
  for (const subscription of dueRenewals) {
    try {
      await sendRenewalReminderEmail({
        subscription,
        daysUntil: daysBetween(now, subscription.currentPeriodEnd),
      });
      await runAsSystem('mark a renewal reminder sent', () =>
        prisma.subscription.update({
          where: { id: subscription.id },
          data: { renewalReminderSentAt: now },
        }),
      );
      renewalsSent += 1;
    } catch (error) {
      log.error({ err: error, subscriptionId: subscription.id }, 'Renewal reminder failed');
    }
  }

  let trialsSent = 0;
  for (const subscription of dueTrials) {
    try {
      await sendTrialEndingEmail({
        subscription,
        daysUntil: daysBetween(now, subscription.trialEndsAt),
      });
      await runAsSystem('mark a trial reminder sent', () =>
        prisma.subscription.update({
          where: { id: subscription.id },
          data: { trialReminderSentAt: now },
        }),
      );
      trialsSent += 1;
    } catch (error) {
      log.error({ err: error, subscriptionId: subscription.id }, 'Trial reminder failed');
    }
  }

  return { renewalsSent, trialsSent };
}

/**
 * Win-back: one email, some weeks after a subscription ended.
 *
 * Deliberately a single message. A customer who left and is being emailed for
 * the fourth time is not being won back, they are being harassed — and the
 * `winBackSentAt` marker lives in the audit log rather than a column precisely
 * so that "have we already done this" has one answer.
 */
export async function runWinBackCampaign({ now = new Date(), afterDays = 21, dryRun = false } = {}) {
  const windowStart = addDays(now, -(afterDays + 7));
  const windowEnd = addDays(now, -afterDays);

  const candidates = await runAsSystem('find recently ended subscriptions', () =>
    prisma.subscription.findMany({
      where: { status: 'EXPIRED', endedAt: { gte: windowStart, lte: windowEnd } },
      include: { plan: true, tenant: { select: { id: true, slug: true, name: true } } },
    }),
  );

  const eligible = [];
  for (const subscription of candidates) {
    const alreadySent = await runAsSystem('check for an earlier win-back', () =>
      prisma.auditLog.findFirst({
        where: { action: 'subscription.win_back_sent', entityId: subscription.id },
      }),
    );
    if (!alreadySent) eligible.push(subscription);
  }

  if (dryRun) {
    return { dryRun: true, wouldSend: eligible.length, tenants: eligible.map((s) => s.tenant.slug) };
  }

  let sent = 0;
  for (const subscription of eligible) {
    try {
      await sendWinBackEmail({ subscription });
      await recordAudit({
        action: 'subscription.win_back_sent',
        entityType: 'Subscription',
        entityId: subscription.id,
        tenantId: subscription.tenantId,
        after: { sentAt: now },
        actor: { type: 'SYSTEM' },
      });
      sent += 1;
    } catch (error) {
      log.error({ err: error, subscriptionId: subscription.id }, 'Win-back email failed');
    }
  }

  return { sent };
}

// =============================================================================
//  Health (module 8.08)
// =============================================================================

/**
 * Subscription health across every tenant.
 *
 * Built for the question an operator actually opens this screen with: *what is
 * about to go wrong?* So it leads with the at-risk counts rather than a total,
 * and every bucket is something somebody can act on today.
 */
export async function getSubscriptionHealth({ now = new Date() } = {}) {
  const [byStatus, trialsEnding, renewalsDue, dunning, pendingChanges, cancelling] = await Promise.all([
    runAsSystem('count subscriptions by status', () =>
      prisma.subscription.groupBy({ by: ['status'], _count: { _all: true } }),
    ),
    runAsSystem('count trials ending this week', () =>
      prisma.subscription.count({
        where: { status: 'TRIALING', trialEndsAt: { gt: now, lte: addDays(now, 7) } },
      }),
    ),
    runAsSystem('count renewals due this week', () =>
      prisma.subscription.count({
        where: {
          status: { in: ['ACTIVE', 'PAST_DUE'] },
          cancelAtPeriodEnd: false,
          currentPeriodEnd: { gt: now, lte: addDays(now, 7) },
        },
      }),
    ),
    runAsSystem('count subscriptions in dunning', () =>
      prisma.subscription.count({ where: { failedPaymentCount: { gt: 0 } } }),
    ),
    runAsSystem('count scheduled plan changes', () =>
      prisma.subscription.count({ where: { pendingPlanId: { not: null } } }),
    ),
    runAsSystem('count subscriptions cancelling', () =>
      prisma.subscription.count({
        where: { status: 'CANCELLED', cancelAtPeriodEnd: true, endedAt: null },
      }),
    ),
  ]);

  const counts = Object.fromEntries(byStatus.map((row) => [row.status, row._count._all]));
  const live = LIVE_STATUSES.reduce((sum, status) => sum + (counts[status] ?? 0), 0);

  // MRR from live subscriptions only, with yearly deals spread across twelve
  // months so the number means the same thing for every customer.
  const liveSubscriptions = await runAsSystem('load live subscriptions for MRR', () =>
    prisma.subscription.findMany({
      where: { status: { in: LIVE_STATUSES } },
      select: { amountMinor: true, billingCycle: true, status: true },
    }),
  );

  const mrrMinor = liveSubscriptions
    // A trial has not paid anything yet. Counting it as revenue is how a
    // forecast ends up describing a month that never happened.
    .filter((s) => s.status !== 'TRIALING')
    .reduce(
      (sum, s) => sum + Math.round(s.billingCycle === 'YEARLY' ? s.amountMinor / 12 : s.amountMinor),
      0,
    );

  return {
    generatedAt: now,
    counts: {
      TRIALING: 0,
      ACTIVE: 0,
      PAST_DUE: 0,
      GRACE: 0,
      PAUSED: 0,
      CANCELLED: 0,
      EXPIRED: 0,
      ...counts,
    },
    live,
    mrrMinor,
    arrMinor: mrrMinor * 12,
    atRisk: {
      dunning,
      cancelling,
      trialsEndingIn7Days: trialsEnding,
      renewalsDueIn7Days: renewalsDue,
    },
    pendingPlanChanges: pendingChanges,
  };
}

/** Every lifecycle-relevant detail for one tenant, for the admin drawer. */
export async function getSubscriptionDetail(tenantId) {
  const subscription = await runAsSystem('load a subscription for the admin view', () =>
    prisma.subscription.findFirst({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      include: {
        plan: true,
        planVersion: true,
        tenant: { select: { id: true, slug: true, name: true, status: true } },
        invoices: { orderBy: { createdAt: 'desc' }, take: 12 },
      },
    }),
  );

  if (!subscription) throw new NotFoundError('This workspace has no subscription.');

  const [pendingPlan, creditBalance] = await Promise.all([
    subscription.pendingPlanId
      ? runAsSystem('load the pending plan', () =>
          prisma.plan.findUnique({ where: { id: subscription.pendingPlanId } }),
        )
      : null,
    getCreditBalance(tenantId),
  ]);

  return { ...subscription, pendingPlan, creditBalanceMinor: creditBalance };
}

// -----------------------------------------------------------------------------
// Internals
// -----------------------------------------------------------------------------

async function loadSubscription(id) {
  const subscription = await runAsSystem('load a subscription', () =>
    prisma.subscription.findUnique({
      where: { id },
      include: {
        plan: true,
        planVersion: true,
        tenant: { select: { id: true, slug: true, name: true, status: true, contactEmail: true } },
      },
    }),
  );

  if (!subscription) throw new NotFoundError('Subscription not found.');
  return subscription;
}

async function loadCurrentPlanVersion(planId) {
  const plan = await runAsSystem('load a plan for a subscription change', () =>
    prisma.plan.findFirst({
      // `deletedAt: null` rather than `findUnique`: an archived plan must not be
      // assignable, even though existing subscribers stay on it.
      where: { id: planId, deletedAt: null },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    }),
  );

  if (!plan) throw new NotFoundError('Plan');
  if (!plan.isActive) {
    throw new InvalidStateError(`Plan "${plan.key}" is archived and cannot be assigned.`);
  }

  const planVersion = plan.versions[0];
  if (!planVersion) throw new InvalidStateError('That plan has no current pricing version.');

  return { plan, planVersion };
}

export { LIVE_STATUSES, STATUS_TRANSITIONS };
