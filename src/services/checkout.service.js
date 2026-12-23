import { env } from '../config/env.js';
import { periodEndFor, prorateChange } from '../lib/billing-period.js';
import { InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { applyCreditToInvoice } from './credit.service.js';
import { createInvoice, issuePaymentLink, onInvoicePaid, voidInvoice } from './invoice.service.js';
import { emitEvent } from './notification.service.js';
import { forgetEntitlements } from './entitlement.service.js';
import { changePlan, getLiveSubscription } from './subscription.service.js';

const log = createLogger('checkout');

/**
 * Buying a plan (Phase 48.8).
 *
 * The browser sends a plan and a cycle — nothing else. The amount is worked out
 * here from the plan's current version:
 *
 * - **From Free (or nothing)**: the full price for the cycle; the paid period
 *   starts when the payment is confirmed.
 * - **Upgrade between paid plans**: the prorated difference for the rest of the
 *   period (the same arithmetic as a staff plan change).
 * - **Downgrade**: no payment — scheduled for the period end, as before.
 *
 * A checkout is an invoice paid on Cashfree's hosted page. The plan changes
 * only when the payment is confirmed by the gateway (webhook or
 * reconciliation), never because a browser came back. An unpaid checkout
 * expires after 30 minutes and its invoice is voided.
 */

const SESSION_MINUTES = 30;

/**
 * @param {string} tenantId
 * @param {{ planId: string, billingCycle: 'MONTHLY'|'YEARLY' }} choice
 * @param {{ userId?: string }} [actor]
 */
export async function startCheckout(tenantId, { planId, billingCycle }, { userId } = {}) {
  const target = await runAsSystem('the plan being bought', () =>
    prisma.plan.findFirst({
      where: { id: planId, deletedAt: null, isActive: true, isPublic: true, isEnterprise: false },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    }),
  );
  const version = target?.versions[0];
  if (!version) throw new NotFoundError('Plan');

  const price = billingCycle === 'YEARLY' ? version.yearlyPriceMinor : version.monthlyPriceMinor;
  if (price <= 0) {
    throw new ValidationError([{ field: 'planId', message: 'Choose a paid plan to check out.' }], 'That plan has no price to pay.');
  }

  const current = await getLiveSubscription(tenantId, { required: false });
  if (current && current.planId === target.id && current.billingCycle === billingCycle) {
    throw new InvalidStateError('You are already on this plan.');
  }

  const onPaidPlan = current && current.amountMinor > 0 && current.status !== 'TRIALING';
  let kind = 'subscribe';
  let lines = [{ description: `${target.name} — first ${billingCycle === 'YEARLY' ? 'year' : 'month'}`, unitAmountMinor: price }];

  if (onPaidPlan) {
    const proration = prorateChange({
      currentAmountMinor: current.amountMinor,
      nextAmountMinor: price,
      periodStart: current.currentPeriodStart,
      periodEnd: current.currentPeriodEnd,
      at: new Date(),
    });
    // Cheaper, or nothing to pay now: the existing plan change does it without a payment.
    if (proration.netMinor <= 0) {
      const changed = await changePlan(tenantId, { planId: target.id, billingCycle, reason: 'Chosen by the customer' });
      return { kind: proration.netMinor < 0 ? 'scheduled' : 'changed', status: 'DONE', result: changed };
    }
    kind = 'upgrade';
    lines = [
      { description: `${target.name} — ${proration.daysRemaining} days remaining`, unitAmountMinor: proration.chargeMinor },
      { description: `Unused ${current.plan?.name ?? 'current plan'} — ${proration.daysRemaining} days credited`, unitAmountMinor: -proration.creditMinor },
    ];
  } else if (current?.status === 'TRIALING') {
    // Nothing paid yet: the trial moves to the new plan (existing behaviour).
    const changed = await changePlan(tenantId, { planId: target.id, billingCycle, reason: 'Chosen by the customer' });
    return { kind: 'changed', status: 'DONE', result: changed };
  }

  // One open checkout per workspace: a newer choice replaces an older one.
  await expireOpenCheckouts({ tenantId, reason: 'Replaced by a newer checkout.' });

  const now = new Date();
  const invoice = await createInvoice({
    tenantId,
    subscriptionId: current?.id ?? null,
    type: kind === 'subscribe' ? 'SUBSCRIPTION' : 'ONE_OFF',
    currency: target.currency,
    periodStart: now,
    periodEnd: kind === 'subscribe' ? periodEndFor(now, billingCycle) : current.currentPeriodEnd,
    notes: `Checkout: ${current?.plan?.name ?? 'Free'} → ${target.name} (${billingCycle.toLowerCase()})`,
    lineItems: lines,
  });

  const session = await runAsSystem('open a checkout', () =>
    prisma.checkoutSession.create({
      data: {
        tenantId,
        kind,
        planId: target.id,
        planVersionId: version.id,
        billingCycle,
        priceMinor: price,
        amountMinor: invoice.totalMinor,
        currency: target.currency,
        invoiceId: invoice.id,
        expiresAt: new Date(now.getTime() + SESSION_MINUTES * 60_000),
        createdById: userId ?? null,
      },
    }),
  );

  await recordAudit({
    action: 'checkout.started',
    entityType: 'CheckoutSession',
    entityId: session.id,
    tenantId,
    after: { plan: target.key, billingCycle, kind, amountMinor: invoice.totalMinor },
  });

  // Credit the workspace holds is spent first; it may pay the whole thing.
  const credited = await applyCreditToInvoice(invoice);
  if (credited?.invoice?.status === 'PAID') {
    await completeCheckout(invoice.id);
    return { sessionId: session.id, kind, status: 'PAID', amountMinor: 0, currency: target.currency };
  }

  const link = await issuePaymentLink(invoice.id, { returnUrl: `${env.APP_PUBLIC_URL}/app/usage/checkout/${session.id}` });
  await runAsSystem('remember the order', () =>
    prisma.checkoutSession.update({ where: { id: session.id }, data: { orderId: link.orderId } }),
  );

  return {
    sessionId: session.id,
    kind,
    status: 'OPEN',
    amountMinor: invoice.totalMinor - (credited?.invoice?.amountPaidMinor ?? 0),
    currency: target.currency,
    checkoutUrl: link.checkoutUrl,
    paymentSessionId: link.paymentSessionId,
    expiresAt: session.expiresAt,
  };
}

/**
 * Buy an add-on (Phase 48.15): its monthly price × quantity now, through the
 * same hosted checkout; it starts when the payment is confirmed and renews
 * with the subscription.
 *
 * @param {string} tenantId
 * @param {{ addOnId: string, quantity?: number }} choice
 * @param {{ userId?: string }} [actor]
 */
export async function startAddOnCheckout(tenantId, { addOnId, quantity = 1 }, { userId } = {}) {
  const addOn = await runAsSystem('the add-on being bought', () => prisma.addOn.findFirst({ where: { id: addOnId, isActive: true } }));
  if (!addOn) throw new NotFoundError('Add-on');
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    throw new ValidationError([{ field: 'quantity', message: 'Choose 1 to 20.' }], 'Choose 1 to 20.');
  }
  const current = await getLiveSubscription(tenantId, { required: false });
  await expireOpenCheckouts({ tenantId, reason: 'Replaced by a newer checkout.' });

  const now = new Date();
  const invoice = await createInvoice({
    tenantId,
    subscriptionId: current?.id ?? null,
    type: 'ONE_OFF',
    currency: addOn.currency,
    periodStart: now,
    periodEnd: current?.currentPeriodEnd ?? periodEndFor(now, 'MONTHLY'),
    notes: `Add-on: ${addOn.name}${quantity > 1 ? ` × ${quantity}` : ''}`,
    lineItems: [{ description: `${addOn.name} — first month`, quantity, unitAmountMinor: addOn.priceMinor }],
  });
  const session = await runAsSystem('open an add-on checkout', () =>
    prisma.checkoutSession.create({
      data: {
        tenantId,
        kind: 'addon',
        addOnId: addOn.id,
        quantity,
        billingCycle: 'MONTHLY',
        priceMinor: addOn.priceMinor * quantity,
        amountMinor: invoice.totalMinor,
        currency: addOn.currency,
        invoiceId: invoice.id,
        expiresAt: new Date(now.getTime() + SESSION_MINUTES * 60_000),
        createdById: userId ?? null,
      },
    }),
  );
  const credited = await applyCreditToInvoice(invoice);
  if (credited?.invoice?.status === 'PAID') {
    await completeCheckout(invoice.id);
    return { sessionId: session.id, kind: 'addon', status: 'PAID', amountMinor: 0, currency: addOn.currency };
  }
  const link = await issuePaymentLink(invoice.id, { returnUrl: `${env.APP_PUBLIC_URL}/app/usage/checkout/${session.id}` });
  await runAsSystem('remember the order', () => prisma.checkoutSession.update({ where: { id: session.id }, data: { orderId: link.orderId } }));
  return { sessionId: session.id, kind: 'addon', status: 'OPEN', amountMinor: invoice.totalMinor, currency: addOn.currency, checkoutUrl: link.checkoutUrl, paymentSessionId: link.paymentSessionId, expiresAt: session.expiresAt };
}

/**
 * The payment was confirmed: move the workspace to what it bought. Runs once
 * per checkout, whatever number of webhooks arrive.
 *
 * @param {string} invoiceId
 */
export async function completeCheckout(invoiceId) {
  const session = await runAsSystem('find the checkout for an invoice', () =>
    prisma.checkoutSession.findUnique({ where: { invoiceId } }),
  );
  if (!session) return null; // not a checkout invoice

  const now = new Date();
  const claimed = await runAsSystem('claim a paid checkout', () =>
    prisma.checkoutSession.updateMany({
      where: { id: session.id, status: { in: ['OPEN', 'EXPIRED'] } },
      data: { status: 'PAID', completedAt: now },
    }),
  );
  if (claimed.count !== 1) return session; // done already

  if (session.kind === 'addon') {
    // Phase 48.15: the add-on starts now and renews with the subscription.
    const current = await getLiveSubscription(session.tenantId, { required: false });
    await runAsSystem('start an add-on', () =>
      prisma.tenantAddOn.create({
        data: { tenantId: session.tenantId, addOnId: session.addOnId, quantity: session.quantity, startsAt: now, subscriptionId: current?.id ?? null },
      }),
    );
    forgetEntitlements(session.tenantId);
    await recordAudit({ action: 'add_on.purchased', entityType: 'CheckoutSession', entityId: session.id, tenantId: session.tenantId, after: { addOnId: session.addOnId, quantity: session.quantity } });
    return { ...session, status: 'PAID' };
  }

  const [current, plan] = await Promise.all([
    getLiveSubscription(session.tenantId, { required: false }),
    runAsSystem('read the plan bought', () => prisma.plan.findUnique({ where: { id: session.planId } })),
  ]);

  const terms = {
    planId: session.planId,
    planVersionId: session.planVersionId,
    billingCycle: session.billingCycle,
    amountMinor: session.priceMinor,
    currency: session.currency,
    status: 'ACTIVE',
    cancelAtPeriodEnd: false,
    cancelledAt: null,
    pendingPlanId: null,
    pendingPlanVersionId: null,
    pendingBillingCycle: null,
    pendingAmountMinor: null,
    pendingChangeAt: null,
    failedPaymentCount: 0,
    gracePeriodEndsAt: null,
  };

  await runAsSystem('apply what was bought', async () => {
    if (session.kind === 'subscribe' || !current) {
      // A new paid period starts now; the paid invoice covers it.
      const period = { currentPeriodStart: now, currentPeriodEnd: periodEndFor(now, session.billingCycle) };
      if (current) {
        await prisma.subscription.update({ where: { id: current.id }, data: { ...terms, ...period } });
      } else {
        await prisma.subscription.create({ data: { tenantId: session.tenantId, ...terms, ...period } });
      }
    } else {
      // An upgrade keeps the period; the paid invoice was its prorated difference.
      await prisma.subscription.update({ where: { id: current.id }, data: terms });
    }
    await prisma.invoice.update({ where: { id: invoiceId }, data: { subscriptionId: current?.id ?? undefined } });
  });

  await recordAudit({
    action: 'checkout.completed',
    entityType: 'CheckoutSession',
    entityId: session.id,
    tenantId: session.tenantId,
    after: { plan: plan?.key, billingCycle: session.billingCycle, kind: session.kind },
  });
  const tenant = await runAsSystem('tenant name', () =>
    prisma.tenant.findUnique({ where: { id: session.tenantId }, select: { name: true } }),
  );
  await emitEvent(
    'subscription.plan_changed',
    { tenantId: session.tenantId, tenantName: tenant?.name, planName: plan?.name, direction: 'upgrade' },
    { tenantId: session.tenantId },
  ).catch((error) => log.error({ err: error }, 'Could not announce a plan change'));

  return { ...session, status: 'PAID' };
}

onInvoicePaid((invoice) => completeCheckout(invoice.id));

/**
 * What the return page polls.
 *
 * @param {string} tenantId
 * @param {string} sessionId
 */
export async function getCheckout(tenantId, sessionId) {
  const session = await runAsSystem('read a checkout', () =>
    prisma.checkoutSession.findFirst({ where: { id: sessionId, tenantId } }),
  );
  if (!session) throw new NotFoundError('Checkout');
  const [plan, invoice] = await runAsSystem('checkout details', () =>
    Promise.all([
      session.planId
        ? prisma.plan.findUnique({ where: { id: session.planId }, select: { name: true, key: true } })
        : prisma.addOn.findUnique({ where: { id: session.addOnId }, select: { name: true, key: true } }),
      prisma.invoice.findUnique({ where: { id: session.invoiceId }, select: { number: true, status: true } }),
    ]),
  );
  return {
    id: session.id,
    status: session.status,
    kind: session.kind,
    plan,
    billingCycle: session.billingCycle,
    amountMinor: session.amountMinor,
    currency: session.currency,
    invoice,
    expiresAt: session.expiresAt,
    completedAt: session.completedAt,
  };
}

/**
 * Close checkouts nobody paid: expired, and their invoices voided so they do
 * not chase the customer. A payment that still arrives later completes it.
 *
 * @param {{ tenantId?: string, now?: Date, reason?: string }} [options]
 */
export async function expireOpenCheckouts({ tenantId, now = new Date(), reason = 'The checkout was not paid in time.' } = {}) {
  const open = await runAsSystem('find open checkouts', () =>
    prisma.checkoutSession.findMany({
      where: { status: 'OPEN', ...(tenantId ? { tenantId } : { expiresAt: { lt: now } }) },
      select: { id: true, invoiceId: true },
    }),
  );
  for (const session of open) {
    const closed = await runAsSystem('expire a checkout', () =>
      prisma.checkoutSession.updateMany({ where: { id: session.id, status: 'OPEN' }, data: { status: 'EXPIRED' } }),
    );
    if (closed.count !== 1) continue;
    await voidInvoice(session.invoiceId, reason).catch((error) =>
      log.warn({ err: error, invoiceId: session.invoiceId }, 'Could not void an expired checkout invoice'),
    );
  }
  return { expired: open.length };
}

