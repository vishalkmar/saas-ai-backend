import { periodEndFor } from '../lib/billing-period.js';
import { InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { emitEvent } from './notification.service.js';
import { createRefund, getOrder, getOrderPayments, invoiceNumberOfOrder, toMinor } from './cashfree.service.js';
import { applyCreditToInvoice } from './credit.service.js';
import { renewalAddOnLines } from './add-on.service.js';
import { createInvoice, recordFailedPayment, settleInvoice } from './invoice.service.js';
import { applyPendingChange } from './subscription.service.js';
import { sendDunningEmail, sendPaymentReceiptEmail } from './billing-notification.service.js';

const log = createLogger('billing');

/**
 * Money movement: webhooks in, dunning out, refunds, and reconciliation.
 *
 * The invariant everything here protects: **a payment event may arrive twice,
 * out of order, or never.** Gateways retry, networks drop, and a customer can
 * close the tab before the redirect fires. So every handler is idempotent, the
 * database is recomputed from payment rows rather than incremented, and a
 * nightly job checks our version of events against the gateway's.
 */

// =============================================================================
//  Webhooks (modules 7.03, 7.04)
// =============================================================================

/**
 * Map a verified Cashfree webhook onto our own records.
 *
 * Cashfree's event names are treated as data, not as control flow: an unknown
 * type is logged and acknowledged rather than erroring, because returning a
 * non-2xx makes the gateway retry forever for an event we will never
 * understand.
 *
 * @param {{type: string, data: object}} event
 */
export async function handleCashfreeWebhook(event) {
  const type = event.type ?? event.event_type;
  const data = event.data ?? {};

  log.info({ type, orderId: data.order?.order_id }, 'Cashfree webhook received');

  switch (type) {
    case 'PAYMENT_SUCCESS_WEBHOOK':
      return onPaymentSuccess(data);

    case 'PAYMENT_FAILED_WEBHOOK':
    case 'PAYMENT_USER_DROPPED_WEBHOOK':
      return onPaymentFailed(data, type);

    case 'REFUND_STATUS_WEBHOOK':
      return onRefundStatus(data);

    default:
      // Acknowledged deliberately. An unrecognised event is not an error on our
      // side, and making the gateway retry it indefinitely helps nobody.
      log.warn({ type }, 'Unhandled Cashfree webhook type — acknowledged without action');
      return { handled: false, type };
  }
}

async function onPaymentSuccess(data) {
  const order = data.order ?? {};
  const payment = data.payment ?? {};

  const result = await settleInvoice({
    invoiceNumber: invoiceNumberOfOrder(order.order_id),
    gatewayPaymentId: String(payment.cf_payment_id),
    amountMinor: toMinor(payment.payment_amount ?? order.order_amount),
    method: paymentMethodOf(payment),
    rawPayload: data,
  });

  if (result.duplicate) return { handled: true, duplicate: true };

  // A settled setup fee is the last thing standing between a signed customer
  // and a working account, so it is worth knowing about promptly.
  await sendPaymentReceiptEmail(result.invoice).catch((error) =>
    log.error({ err: error, invoiceId: result.invoice.id }, 'Receipt email failed'),
  );

  await emitEvent(
    'billing.payment_succeeded',
    {
      tenantId: result.invoice.tenantId,
      tenantName: result.invoice.tenant?.name ?? null,
      invoiceNumber: result.invoice.number,
      amountMinor: result.invoice.amountPaidMinor,
      currency: result.invoice.currency,
    },
    { tenantId: result.invoice.tenantId },
  ).catch((error) => log.error({ err: error }, 'billing.payment_succeeded event failed'));

  if (result.invoice.subscriptionId && result.invoice.status === 'PAID') {
    await clearDunning(result.invoice.subscriptionId);
  }

  return { handled: true, invoiceNumber: result.invoice.number, status: result.invoice.status };
}

async function onPaymentFailed(data, type) {
  const order = data.order ?? {};
  const payment = data.payment ?? {};

  const invoice = await recordFailedPayment({
    invoiceNumber: invoiceNumberOfOrder(order.order_id),
    gatewayPaymentId: String(payment.cf_payment_id ?? `${order.order_id}-failed-${Date.now()}`),
    amountMinor: toMinor(payment.payment_amount ?? order.order_amount ?? 0),
    failureCode: data.error_details?.error_code ?? type,
    failureMessage: data.error_details?.error_description ?? 'Payment did not complete',
    rawPayload: data,
  });

  await emitEvent(
    'billing.payment_failed',
    {
      tenantId: invoice.tenantId,
      tenantName: invoice.tenant?.name ?? null,
      invoiceNumber: invoice.number,
      amountMinor: invoice.totalMinor,
      currency: invoice.currency,
      attempt: invoice.payments?.length ?? 1,
    },
    { tenantId: invoice.tenantId },
  ).catch((error) => log.error({ err: error }, 'billing.payment_failed event failed'));

  if (invoice.subscriptionId) await escalateDunning(invoice.subscriptionId, invoice);

  return { handled: true, invoiceNumber: invoice.number, status: 'FAILED' };
}

async function onRefundStatus(data) {
  const refund = data.refund ?? {};
  const cfRefundId = String(refund.cf_refund_id ?? '');

  const existing = await runAsSystem('match a refund webhook', () =>
    prisma.refund.findFirst({ where: { gatewayRefundId: cfRefundId } }),
  );

  if (!existing) {
    log.warn({ cfRefundId }, 'Refund webhook for an unknown refund');
    return { handled: false };
  }

  const status = refund.refund_status === 'SUCCESS' ? 'SUCCESS' : 'FAILED';

  await runAsSystem('update a refund', () =>
    prisma.refund.update({
      where: { id: existing.id },
      data: { status, processedAt: new Date() },
    }),
  );

  await recordAudit({
    action: 'refund.status_updated',
    entityType: 'Refund',
    entityId: existing.id,
    after: { status, cfRefundId },
    actor: { type: 'SYSTEM' },
  });

  return { handled: true, refundId: existing.id, status };
}

/** Cashfree reports the instrument in one of several shapes. */
function paymentMethodOf(payment) {
  const group = payment.payment_group;
  if (group) return group;

  const method = payment.payment_method;
  if (typeof method === 'string') return method;
  if (method && typeof method === 'object') return Object.keys(method)[0] ?? 'unknown';
  return 'unknown';
}

// =============================================================================
//  Dunning (module 7.05)
// =============================================================================

/**
 * How a failed recurring payment escalates.
 *
 * The shape matters more than the numbers: a customer whose card expired should
 * be reminded, not cut off, and a customer who has ignored four weeks of
 * reminders is not going to pay. Suspension is the last step, not the first.
 */
const DUNNING_STEPS = [
  { attempt: 1, status: 'PAST_DUE', graceDays: 3, action: 'remind' },
  { attempt: 2, status: 'PAST_DUE', graceDays: 7, action: 'remind' },
  { attempt: 3, status: 'GRACE', graceDays: 14, action: 'warn' },
  { attempt: 4, status: 'GRACE', graceDays: 0, action: 'final_warning' },
];

async function escalateDunning(subscriptionId, invoice) {
  const subscription = await runAsSystem('load the subscription for dunning', () =>
    prisma.subscription.findUnique({
      where: { id: subscriptionId },
      include: { tenant: { include: { ownerUser: true } }, plan: true },
    }),
  );

  if (!subscription || !['ACTIVE', 'PAST_DUE', 'GRACE'].includes(subscription.status)) {
    return { escalated: false };
  }

  const attempt = subscription.failedPaymentCount + 1;
  const step = DUNNING_STEPS.find((s) => s.attempt === attempt) ?? DUNNING_STEPS.at(-1);

  const updated = await runAsSystem('escalate dunning', () =>
    prisma.subscription.update({
      where: { id: subscriptionId },
      data: {
        failedPaymentCount: attempt,
        status: step.status,
        gracePeriodEndsAt: new Date(Date.now() + step.graceDays * 86_400_000),
      },
    }),
  );

  await recordAudit({
    action: 'subscription.dunning_escalated',
    entityType: 'Subscription',
    entityId: subscriptionId,
    tenantId: subscription.tenantId,
    before: { status: subscription.status, failedPaymentCount: subscription.failedPaymentCount },
    after: { status: step.status, failedPaymentCount: attempt, action: step.action },
    actor: { type: 'SYSTEM' },
  });

  await sendDunningEmail({ subscription, invoice, step, attempt }).catch((error) =>
    log.error({ err: error, subscriptionId }, 'Dunning email failed'),
  );

  log.warn(
    { subscriptionId, tenant: subscription.tenant.slug, attempt, action: step.action },
    'Dunning escalated',
  );

  return { escalated: true, attempt, status: updated.status, action: step.action };
}

/** A successful payment ends dunning and restores the subscription. */
async function clearDunning(subscriptionId) {
  const subscription = await runAsSystem('clear dunning', () =>
    prisma.subscription.findUnique({ where: { id: subscriptionId } }),
  );

  if (!subscription || subscription.failedPaymentCount === 0) return;

  await runAsSystem('clear dunning', () =>
    prisma.subscription.update({
      where: { id: subscriptionId },
      data: { failedPaymentCount: 0, status: 'ACTIVE', gracePeriodEndsAt: null },
    }),
  );

  await recordAudit({
    action: 'subscription.dunning_cleared',
    entityType: 'Subscription',
    entityId: subscriptionId,
    tenantId: subscription.tenantId,
    before: { status: subscription.status, failedPaymentCount: subscription.failedPaymentCount },
    after: { status: 'ACTIVE', failedPaymentCount: 0 },
    actor: { type: 'SYSTEM' },
  });

  log.info({ subscriptionId }, 'Dunning cleared — payment received');
}

/**
 * Suspend subscriptions whose grace period has run out.
 *
 * Deliberately **not** part of the webhook path: cutting a customer off is a
 * consequence of time passing, not of a single failed charge, and it should
 * happen on a schedule somebody can see and pause. Phase 8 owns that schedule.
 */
export async function runDunningSweep({ now = new Date(), dryRun = false } = {}) {
  const expired = await runAsSystem('find subscriptions past their grace period', () =>
    prisma.subscription.findMany({
      where: {
        status: 'GRACE',
        gracePeriodEndsAt: { lt: now },
        failedPaymentCount: { gte: DUNNING_STEPS.length },
      },
      include: { tenant: { select: { id: true, slug: true, name: true, status: true } } },
    }),
  );

  if (dryRun) {
    return {
      dryRun: true,
      wouldSuspend: expired.length,
      subscriptions: expired.map((s) => ({ id: s.id, tenant: s.tenant.slug })),
    };
  }

  const suspended = [];

  for (const subscription of expired) {
    await runAsSystem('suspend after dunning', () =>
      prisma.subscription.update({ where: { id: subscription.id }, data: { status: 'PAST_DUE' } }),
    );

    // The tenant is suspended through the provisioning service so that sessions
    // are revoked and the reason is recorded the same way a manual suspension
    // would be — one code path, one audit shape.
    if (subscription.tenant.status === 'ACTIVE') {
      const { suspendTenant } = await import('./tenant-provisioning.service.js');
      await suspendTenant(
        subscription.tenantId,
        `Non-payment: ${subscription.failedPaymentCount} failed attempts, grace period expired`,
      ).catch((error) =>
        log.error({ err: error, tenantId: subscription.tenantId }, 'Auto-suspension failed'),
      );
    }

    suspended.push({ subscriptionId: subscription.id, tenant: subscription.tenant.slug });
  }

  if (suspended.length > 0) log.warn({ count: suspended.length }, 'Suspended for non-payment');
  return { suspended: suspended.length, subscriptions: suspended };
}

// =============================================================================
//  Refunds (module 7.06)
// =============================================================================

/**
 * Refund a captured payment.
 *
 * Finance-only at the route layer. Two guards here that the UI cannot enforce:
 * a refund can never exceed what was actually captured, and the sum of refunds
 * against one payment can never exceed that payment.
 */
export async function refundPayment(paymentId, { amountMinor, reason, initiatedById }) {
  const payment = await runAsSystem('load the payment being refunded', () =>
    prisma.payment.findUnique({
      where: { id: paymentId },
      include: { refunds: true, invoice: true },
    }),
  );

  if (!payment) throw new NotFoundError('Payment');
  if (payment.status !== 'SUCCESS') {
    throw new InvalidStateError('Only a captured payment can be refunded.', {
      status: payment.status,
    });
  }
  if (payment.gateway === 'manual') {
    throw new InvalidStateError(
      'This payment was recorded manually and was never captured by the gateway. Refund it the same way it was received.',
    );
  }

  const alreadyRefunded = payment.refunds
    .filter((r) => r.status !== 'FAILED')
    .reduce((sum, r) => sum + r.amountMinor, 0);

  const requested = amountMinor ?? payment.amountMinor - alreadyRefunded;

  if (requested <= 0) throw new InvalidStateError('There is nothing left to refund.');
  if (alreadyRefunded + requested > payment.amountMinor) {
    throw new InvalidStateError('That would refund more than was captured.', {
      capturedMinor: payment.amountMinor,
      alreadyRefundedMinor: alreadyRefunded,
      requestedMinor: requested,
    });
  }

  // The row is created first so its id can be the gateway's idempotency key —
  // a retry after a timeout then reuses it instead of refunding twice.
  const refund = await runAsSystem('create the refund record', () =>
    prisma.refund.create({
      data: {
        paymentId: payment.id,
        amountMinor: requested,
        currency: payment.currency,
        reason,
        status: 'PENDING',
        initiatedById,
      },
    }),
  );

  try {
    const gatewayRefund = await createRefund({
      orderId: payment.gatewayOrderId,
      refundId: refund.id,
      amountMinor: requested,
      reason,
    });

    await runAsSystem('attach the gateway refund id', () =>
      prisma.refund.update({
        where: { id: refund.id },
        data: {
          gatewayRefundId: gatewayRefund.cfRefundId,
          status: gatewayRefund.status === 'SUCCESS' ? 'SUCCESS' : 'PENDING',
          processedAt: gatewayRefund.status === 'SUCCESS' ? new Date() : null,
        },
      }),
    );

    const fullyRefunded = alreadyRefunded + requested >= payment.amountMinor;
    await runAsSystem('mark the payment refunded', () =>
      prisma.payment.update({
        where: { id: payment.id },
        data: { status: fullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
      }),
    );

    if (fullyRefunded && payment.invoiceId) {
      await runAsSystem('mark the invoice refunded', () =>
        prisma.invoice.update({ where: { id: payment.invoiceId }, data: { status: 'REFUNDED' } }),
      );
    }

    await recordAudit({
      action: 'payment.refunded',
      entityType: 'Payment',
      entityId: payment.id,
      tenantId: payment.tenantId,
      before: { status: payment.status, amountMinor: payment.amountMinor },
      after: {
        refundId: refund.id,
        amountMinor: requested,
        gatewayRefundId: gatewayRefund.cfRefundId,
        fullyRefunded,
      },
      reason,
    });

    log.info({ paymentId, refundId: refund.id, amountMinor: requested }, 'Refund issued');
    return { ...refund, gatewayRefundId: gatewayRefund.cfRefundId };
  } catch (error) {
    await runAsSystem('mark the refund failed', () =>
      prisma.refund.update({ where: { id: refund.id }, data: { status: 'FAILED' } }),
    );

    await recordAudit({
      action: 'payment.refund_failed',
      entityType: 'Payment',
      entityId: payment.id,
      tenantId: payment.tenantId,
      after: { refundId: refund.id, error: error.message },
      reason,
    });

    throw error;
  }
}

// =============================================================================
//  Reconciliation (module 7.09)
// =============================================================================

/**
 * Compare our record of what was paid against the gateway's.
 *
 * This exists because webhooks are not a guarantee. One dropped delivery means
 * a customer who paid still shows as owing, gets a dunning email, and
 * eventually gets suspended — a failure the customer experiences and we do not
 * see. The job walks recent unpaid invoices and asks Cashfree directly.
 *
 * It **repairs** missed payments (the gateway is authoritative about what it
 * collected) and **reports** everything else rather than guessing.
 */
export async function runReconciliation({ sinceDays = 7, dryRun = false } = {}) {
  const since = new Date(Date.now() - sinceDays * 86_400_000);

  const candidates = await runAsSystem('find invoices to reconcile', () =>
    prisma.invoice.findMany({
      where: {
        status: { in: ['OPEN', 'PARTIALLY_PAID', 'OVERDUE'] },
        issuedAt: { gte: since },
        type: { not: 'CREDIT_NOTE' },
      },
      include: { payments: true },
    }),
  );

  const report = { checked: candidates.length, repaired: [], discrepancies: [], unreachable: 0 };

  for (const invoice of candidates) {
    // Every order opened for the invoice: its number, and any `_R<n>` reopened
    // after an order expired (48.18). The paid one, if any, settles it.
    const orderIds = [...new Set([invoice.number, ...invoice.payments.map((p) => p.gatewayOrderId).filter(Boolean)])];
    let order = null;
    let unreachable = false;
    for (const orderId of orderIds) {
      try {
        const found = await getOrder(orderId);
        if (found && (found.order_status === 'PAID' || !order)) order = found;
        if (found?.order_status === 'PAID') break;
      } catch {
        unreachable = true;
      }
    }
    if (!order) {
      if (unreachable) report.unreachable += 1;
      continue;
    }

    if (order.order_status === 'PAID') {
      const payments = await getOrderPayments(order.order_id).catch(() => []);
      const captured = payments.find((p) => p.payment_status === 'SUCCESS');
      if (!captured) continue;

      const entry = {
        invoiceNumber: invoice.number,
        tenantId: invoice.tenantId,
        gatewaySays: 'PAID',
        weSay: invoice.status,
        amountMinor: toMinor(captured.payment_amount),
      };

      if (dryRun) {
        report.discrepancies.push(entry);
        continue;
      }

      // The gateway took the money; our record is the one that is wrong.
      await settleInvoice({
        invoiceNumber: invoice.number,
        gatewayPaymentId: String(captured.cf_payment_id),
        amountMinor: toMinor(captured.payment_amount),
        method: paymentMethodOf(captured),
        rawPayload: { reconciled: true, order, payment: captured },
      });

      await recordAudit({
        action: 'billing.reconciliation_repaired',
        entityType: 'Invoice',
        entityId: invoice.id,
        tenantId: invoice.tenantId,
        before: { status: invoice.status },
        after: { status: 'PAID', source: 'reconciliation' },
        reason: 'Gateway reported a payment we had not recorded — webhook presumed lost',
        actor: { type: 'SYSTEM' },
      });

      report.repaired.push(entry);
      log.warn(entry, 'Reconciliation repaired a missed payment');
    }
  }

  if (report.repaired.length > 0 || report.discrepancies.length > 0) {
    log.warn(
      { repaired: report.repaired.length, discrepancies: report.discrepancies.length },
      'Reconciliation found differences',
    );
  }

  return report;
}

// =============================================================================
//  Recurring billing (module 7.02)
// =============================================================================

/**
 * Raise the next period's invoice for every subscription due today.
 *
 * Invoice-first, charge-second: the invoice is the record of what is owed and
 * exists whether or not the charge succeeds. Phase 8 adds proration and trial
 * conversion on top; what lands here is the cycle itself.
 */
export async function runRecurringBilling({ now = new Date(), dryRun = false } = {}) {
  const due = await runAsSystem('find subscriptions due for renewal', () =>
    prisma.subscription.findMany({
      where: {
        status: { in: ['ACTIVE', 'PAST_DUE', 'GRACE'] },
        currentPeriodEnd: { lte: now },
      },
      include: {
        tenant: { select: { id: true, slug: true, name: true, status: true, contactEmail: true } },
        plan: { select: { key: true, name: true } },
      },
    }),
  );

  const billable = due.filter((s) => s.tenant.status === 'ACTIVE');

  if (dryRun) {
    return {
      dryRun: true,
      wouldBill: billable.length,
      skippedInactive: due.length - billable.length,
      subscriptions: billable.map((s) => ({
        tenant: s.tenant.slug,
        amountMinor: s.amountMinor,
        periodEnd: s.currentPeriodEnd,
      })),
    };
  }

  const raised = [];

  for (const subscription of billable) {
    /*
     * A scheduled downgrade lands **here**, at the period boundary, before the
     * new invoice is priced. Doing it in this order is the whole point: the
     * customer had every day they paid for at the old plan, and the first
     * invoice under the new terms is the first one they are charged for.
     */
    const terms = subscription.pendingPlanId ? await applyPendingChange(subscription.id) : subscription;

    const periodStart = subscription.currentPeriodEnd;
    const cycle = terms.billingCycle ?? subscription.billingCycle;
    const periodEnd = periodEndFor(periodStart, cycle);

    // Phase 48.15: add-ons kept into the new period are billed with it.
    const addOnLines = await renewalAddOnLines(subscription.tenantId, periodStart, cycle);

    // Phase 48.7: a free plan simply starts its next month — a ₹0 invoice
    // every month would be noise in the customer's billing and in revenue.
    if ((terms.amountMinor ?? subscription.amountMinor) === 0 && addOnLines.length === 0) {
      await runAsSystem('start the next free month', () =>
        prisma.subscription.update({
          where: { id: subscription.id },
          data: { currentPeriodStart: periodStart, currentPeriodEnd: periodEnd, renewalReminderSentAt: null },
        }),
      );
      continue;
    }

    // Guard against a double run: the same period must not be invoiced twice.
    const existing = await runAsSystem('check for an existing period invoice', () =>
      prisma.invoice.findFirst({
        where: {
          subscriptionId: subscription.id,
          type: 'SUBSCRIPTION',
          periodStart,
          status: { not: 'VOID' },
        },
      }),
    );
    if (existing) continue;

    const planName = terms.plan?.name ?? subscription.plan.name;

    const invoice = await createInvoice({
      tenantId: subscription.tenantId,
      subscriptionId: subscription.id,
      type: 'SUBSCRIPTION',
      currency: subscription.currency,
      periodStart,
      periodEnd,
      lineItems: [
        ...((terms.amountMinor ?? subscription.amountMinor) > 0
          ? [
              {
                description: `${planName} — ${cycle === 'YEARLY' ? 'annual' : 'monthly'} subscription`,
                unitAmountMinor: terms.amountMinor,
              },
            ]
          : []),
        ...addOnLines,
      ],
    });

    // Any credit the customer is holding — from a downgrade or an immediate
    // cancellation — is spent before we ask them for money again.
    await applyCreditToInvoice(invoice);

    await runAsSystem('roll the billing period forward', () =>
      prisma.subscription.update({
        where: { id: subscription.id },
        data: {
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          // Re-arm the reminder so next period's notice is not suppressed by
          // the one we sent for this period.
          renewalReminderSentAt: null,
        },
      }),
    );

    raised.push({
      tenant: subscription.tenant.slug,
      invoiceNumber: invoice.number,
      amountMinor: invoice.totalMinor,
    });
  }

  if (raised.length > 0) log.info({ count: raised.length }, 'Recurring invoices raised');
  return { raised: raised.length, invoices: raised, skippedInactive: due.length - billable.length };
}

export { DUNNING_STEPS };
