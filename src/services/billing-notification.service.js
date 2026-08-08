import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

/**
 * Billing emails (Phase 7, rewired in Phase 10).
 *
 * The dunning sequence is the part worth getting right. A failed payment is
 * usually an expired card, not a customer refusing to pay — so the first
 * messages are helpful and the tone only hardens as the grace period runs out.
 * Leading with "your account will be suspended" on attempt one loses customers
 * who simply needed to update a card.
 *
 * That escalation is expressed as **two templates**, not one with a tone
 * variable: an admin editing the final notice should not risk changing the
 * first reminder, and the two say genuinely different things.
 */

/** Dunning action → template. `warn` shares the gentle copy with `remind`. */
const DUNNING_TEMPLATE = {
  remind: 'billing.payment_failed',
  warn: 'billing.payment_failed',
  final_warning: 'billing.payment_overdue',
};

export async function sendPaymentReceiptEmail(invoice) {
  return sendTemplatedEmail({
    templateKey: 'billing.receipt',
    to: await billingContact(invoice.tenantId),
    tenantId: invoice.tenantId,
    // One receipt per invoice, however many times a webhook is redelivered.
    idempotencyKey: `receipt:${invoice.id}`,
    data: {
      invoiceNumber: invoice.number,
      amountMinor: invoice.amountPaidMinor,
      currency: invoice.currency,
      paidAt: invoice.paidAt ?? new Date(),
      invoicesUrl: `${env.APP_PUBLIC_URL}/app/invoices`,
    },
  });
}

/**
 * @param {object} params
 * @param {object} params.subscription
 * @param {object} params.invoice
 * @param {{action: string, graceDays: number}} params.step
 * @param {number} params.attempt
 */
export async function sendDunningEmail({ subscription, invoice, step, attempt }) {
  const to = subscription.tenant?.ownerUser?.email ?? (await billingContact(subscription.tenantId));

  return sendTemplatedEmail({
    templateKey: DUNNING_TEMPLATE[step.action] ?? 'billing.payment_failed',
    to,
    tenantId: subscription.tenantId,
    // Per invoice **and per attempt**: each escalation is a distinct message
    // the customer is meant to receive, so the key must not collapse them.
    idempotencyKey: `dunning:${invoice.id}:${attempt}`,
    data: {
      tenantName: subscription.tenant?.name ?? 'your workspace',
      invoiceNumber: invoice.number,
      amountMinor: invoice.totalMinor,
      currency: invoice.currency,
      graceDays: step.graceDays,
      payUrl: `${env.APP_PUBLIC_URL}/app/invoices?invoice=${invoice.number}`,
    },
  });
}

async function billingContact(tenantId) {
  const tenant = await runAsSystem('find the billing contact', () =>
    prisma.tenant.findUnique({
      where: { id: tenantId },
      include: { ownerUser: { select: { email: true } } },
    }),
  );
  return tenant?.ownerUser?.email ?? tenant?.contactEmail ?? null;
}
