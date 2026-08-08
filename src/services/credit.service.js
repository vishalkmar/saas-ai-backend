import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';

const log = createLogger('credit');

/**
 * Credit we hold on a customer's behalf.
 *
 * ## Why a ledger and not a balance column
 *
 * A `creditBalanceMinor` column is one missed decrement away from being wrong,
 * and once it is wrong there is nothing to rebuild it from. An append-only
 * ledger can always answer *why* the balance is what it is, which is the
 * question that actually gets asked — by finance, by support, and by the
 * customer.
 *
 * ## Why credit is applied as a payment, not a discount
 *
 * Credit is money the customer has already paid us. Applying it as a discount
 * would reduce the **taxable** amount, which is wrong twice: it under-reports
 * the sale, and it hands back more than the credit is worth because the tax on
 * the reduction goes with it. Applying it as a payment settles the invoice
 * after tax, which is what "you have ₹500 with us" actually means.
 */

/** @param {string} tenantId @returns {Promise<number>} minor units, never negative */
export async function getCreditBalance(tenantId) {
  const { _sum } = await runAsSystem('sum a tenant’s credit ledger', () =>
    prisma.tenantCredit.aggregate({ where: { tenantId }, _sum: { amountMinor: true } }),
  );

  // Clamped: a negative balance would mean we consumed credit that was never
  // granted, which is a bug rather than a debt to collect from the customer.
  return Math.max(0, _sum.amountMinor ?? 0);
}

/**
 * Grant credit.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {number} params.amountMinor  must be positive
 * @param {string} params.reason
 * @param {string} [params.invoiceId]       the credit note that granted it
 * @param {string} [params.subscriptionId]
 * @param {string} [params.createdById]
 */
export async function grantCredit({ tenantId, amountMinor, reason, invoiceId, subscriptionId, createdById }) {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new Error(`grantCredit needs a positive integer amount, got ${amountMinor}`);
  }

  const entry = await runAsSystem('grant credit', () =>
    prisma.tenantCredit.create({
      data: { tenantId, amountMinor, reason, invoiceId, subscriptionId, createdById },
    }),
  );

  await recordAudit({
    action: 'credit.granted',
    entityType: 'TenantCredit',
    entityId: entry.id,
    tenantId,
    after: { amountMinor, reason, invoiceId },
    reason,
  });

  log.info({ tenantId, amountMinor, reason }, 'Credit granted');
  return entry;
}

/**
 * Spend credit against an invoice.
 *
 * Applies **whatever is available up to what is owed** — a partial application
 * is normal and leaves the rest to be collected through the gateway. Does
 * nothing when the balance is zero, so it is safe to call on every invoice.
 *
 * @param {object} invoice  an invoice with `id`, `tenantId`, `totalMinor`, `amountPaidMinor`
 * @returns {Promise<{appliedMinor: number, invoice: object}|null>}
 */
export async function applyCreditToInvoice(invoice) {
  if (['VOID', 'REFUNDED', 'PAID'].includes(invoice.status)) return null;

  const outstanding = invoice.totalMinor - invoice.amountPaidMinor;
  if (outstanding <= 0) return null;

  const balance = await getCreditBalance(invoice.tenantId);
  if (balance <= 0) return null;

  const appliedMinor = Math.min(balance, outstanding);

  const settled = await runAsSystem('apply credit to an invoice', () =>
    prisma.$transaction(async (tx) => {
      await tx.tenantCredit.create({
        data: {
          tenantId: invoice.tenantId,
          // Negative: this consumes the balance.
          amountMinor: -appliedMinor,
          currency: invoice.currency,
          reason: `Applied to invoice ${invoice.number}`,
          invoiceId: invoice.id,
          subscriptionId: invoice.subscriptionId ?? null,
        },
      });

      await tx.payment.create({
        data: {
          tenantId: invoice.tenantId,
          invoiceId: invoice.id,
          status: 'SUCCESS',
          currency: invoice.currency,
          amountMinor: appliedMinor,
          // Not 'cashfree'. Reconciliation must not go looking for this at the
          // gateway — no money moved, a balance we already held was spent.
          gateway: 'credit',
          method: 'account_credit',
          processedAt: new Date(),
        },
      });

      // Recomputed from the payment rows, never incremented — the same rule the
      // gateway settlement path follows, for the same reason.
      const successful = await tx.payment.findMany({
        where: { invoiceId: invoice.id, status: 'SUCCESS' },
        select: { amountMinor: true },
      });
      const paidMinor = successful.reduce((sum, p) => sum + p.amountMinor, 0);
      const status = paidMinor >= invoice.totalMinor ? 'PAID' : 'PARTIALLY_PAID';

      return tx.invoice.update({
        where: { id: invoice.id },
        data: {
          amountPaidMinor: paidMinor,
          status,
          paidAt: status === 'PAID' ? new Date() : null,
        },
      });
    }),
  );

  await recordAudit({
    action: 'credit.applied',
    entityType: 'Invoice',
    entityId: invoice.id,
    tenantId: invoice.tenantId,
    before: { status: invoice.status, amountPaidMinor: invoice.amountPaidMinor },
    after: { status: settled.status, amountPaidMinor: settled.amountPaidMinor, appliedMinor },
    actor: { type: 'SYSTEM' },
  });

  log.info(
    { invoice: invoice.number, appliedMinor, remainingBalance: balance - appliedMinor },
    'Credit applied to invoice',
  );

  return { appliedMinor, invoice: settled };
}

/** @param {string} tenantId */
export async function listCreditEntries(tenantId, { limit = 50 } = {}) {
  return runAsSystem('list credit ledger entries', () =>
    prisma.tenantCredit.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    }),
  );
}
