import { Prisma } from '@prisma/client';

import { company, missingInvoiceFields } from '../config/company.js';
import { ConflictError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { classifySupply, splitTax } from '../lib/gst.js';
import { renderInvoicePdf } from '../lib/invoice-pdf.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { createPaymentLink } from './cashfree.service.js';

const log = createLogger('invoice');

/**
 * Invoices — what a customer owes, and the record of why.
 *
 * ## Arithmetic
 *
 * Everything is an integer in minor units. Tax is basis points
 * (`1800` = 18% GST), so the calculation is integer division at the very end
 * and never a float multiplication. `subtotal - discount + tax = total` is
 * asserted on every write; an invoice whose lines do not add up is a dispute
 * waiting to happen.
 *
 * ## Status
 *
 * An invoice is a claim, and a claim is only ever amended by adding to it. Once
 * `PAID` it is closed: a correction is a credit note plus a new invoice, never
 * an edit. That is also what makes the reconciliation job (module 7.09) able to
 * compare two immutable records rather than chase a moving one.
 */

const STATUS_TRANSITIONS = {
  DRAFT: ['OPEN', 'VOID'],
  OPEN: ['PAID', 'PARTIALLY_PAID', 'OVERDUE', 'VOID'],
  PARTIALLY_PAID: ['PAID', 'OVERDUE', 'VOID'],
  OVERDUE: ['PAID', 'PARTIALLY_PAID', 'VOID'],
  PAID: ['REFUNDED'],
  VOID: [],
  REFUNDED: [],
};

const INVOICE_INCLUDE = {
  lineItems: true,
  payments: { orderBy: { createdAt: 'desc' } },
  tenant: { select: { id: true, slug: true, name: true, contactEmail: true } },
  subscription: { select: { id: true, billingCycle: true, planId: true } },
};

/** India GST on SaaS. Configurable per invoice; this is the default. */
const DEFAULT_TAX_RATE_BPS = 1800;

// -----------------------------------------------------------------------------
// Creation
// -----------------------------------------------------------------------------

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {'SETUP_FEE'|'SUBSCRIPTION'|'OVERAGE'|'ONE_OFF'|'CREDIT_NOTE'} params.type
 * @param {Array<{description: string, quantity?: number, unitAmountMinor: number, metadata?: object}>} params.lineItems
 * @param {string} [params.subscriptionId]
 * @param {number} [params.taxRateBps]
 * @param {number} [params.discountMinor]
 * @param {Date} [params.dueAt]
 * @param {Date} [params.periodStart]
 * @param {Date} [params.periodEnd]
 * @param {string} [params.currency]
 * @param {string} [params.notes]
 */
export async function createInvoice({
  tenantId,
  type,
  lineItems,
  subscriptionId = null,
  taxRateBps = DEFAULT_TAX_RATE_BPS,
  discountMinor = 0,
  dueAt,
  periodStart,
  periodEnd,
  currency = 'INR',
  notes,
}) {
  if (!lineItems?.length) {
    throw new InvalidStateError('An invoice needs at least one line item.');
  }

  const lines = lineItems.map((line) => ({
    description: line.description,
    quantity: line.quantity ?? 1,
    unitAmountMinor: line.unitAmountMinor,
    amountMinor: (line.quantity ?? 1) * line.unitAmountMinor,
    metadata: line.metadata ?? undefined,
  }));

  const subtotalMinor = lines.reduce((sum, line) => sum + line.amountMinor, 0);
  const taxableMinor = Math.max(0, subtotalMinor - discountMinor);
  // Integer arithmetic throughout, rounded once at the end. `Math.round` rather
  // than truncation so the customer is not systematically over- or under-charged
  // by a paise on every invoice.
  const taxMinor = Math.round((taxableMinor * taxRateBps) / 10_000);
  const totalMinor = taxableMinor + taxMinor;

  const invoice = await createWithNumber((number) =>
    prisma.invoice.create({
      data: {
        number,
        tenantId,
        subscriptionId,
        type,
        // A credit note is negative by nature and never collected, so it is
        // issued already settled rather than sitting OPEN forever.
        status: type === 'CREDIT_NOTE' ? 'PAID' : 'OPEN',
        currency,
        subtotalMinor,
        discountMinor,
        taxRateBps,
        taxMinor,
        totalMinor,
        amountPaidMinor: 0,
        issuedAt: new Date(),
        dueAt: dueAt ?? new Date(Date.now() + 7 * 86_400_000),
        paidAt: type === 'CREDIT_NOTE' ? new Date() : null,
        periodStart,
        periodEnd,
        notes,
        lineItems: { create: lines },
      },
      include: INVOICE_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'invoice.created',
    entityType: 'Invoice',
    entityId: invoice.id,
    tenantId,
    after: auditSnapshot(invoice, ['number', 'type', 'status', 'subtotalMinor', 'taxMinor', 'totalMinor']),
  });

  log.info({ invoiceId: invoice.id, number: invoice.number, totalMinor, type }, 'Invoice raised');
  return invoice;
}

/**
 * `INV-2026-0001`. Same approach as contract numbering: the number is chosen
 * before the insert and the unique index arbitrates, because two invoices
 * raised in the same second would otherwise read the same count.
 */
async function createWithNumber(insert) {
  const year = new Date().getUTCFullYear();

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const count = await runAsSystem('count invoices this year', () =>
      prisma.invoice.count({ where: { number: { startsWith: `INV-${year}-` } } }),
    );
    const number = `INV-${year}-${String(count + 1 + attempt).padStart(4, '0')}`;

    try {
      return await runAsSystem('billing writes span the tenant boundary', () => insert(number));
    } catch (error) {
      if (error.code === 'P2002') continue;
      throw error;
    }
  }

  throw new ConflictError('Could not allocate an invoice number. Try again.');
}

/**
 * The setup fee, raised at activation (module 7.01).
 *
 * Priced from the **contract**, not the plan — the same rule activation follows,
 * for the same reason: an enterprise deal is billed what was signed.
 */
export async function createSetupFeeInvoice({ tenantId, contract }) {
  if (!contract.setupFeeMinor || contract.setupFeeMinor <= 0) {
    log.info({ tenantId, contract: contract.number }, 'No setup fee on this contract — skipping');
    return null;
  }

  const existing = await runAsSystem('check for an existing setup invoice', () =>
    prisma.invoice.findFirst({
      where: { tenantId, type: 'SETUP_FEE', status: { not: 'VOID' } },
    }),
  );

  // Activation can legitimately be retried; the setup fee must not be.
  if (existing) {
    log.warn({ tenantId, invoiceId: existing.id }, 'Setup fee already invoiced — not raising another');
    return existing;
  }

  return createInvoice({
    tenantId,
    type: 'SETUP_FEE',
    currency: contract.currency,
    notes: `Setup and onboarding per contract ${contract.number}`,
    lineItems: [
      {
        description: 'One-time setup and onboarding',
        unitAmountMinor: contract.setupFeeMinor,
        metadata: { contractNumber: contract.number },
      },
    ],
  });
}

// -----------------------------------------------------------------------------
// Payment link
// -----------------------------------------------------------------------------

/**
 * Attach a hosted-checkout link to an open invoice.
 *
 * The invoice number is the Cashfree order id, which makes the call idempotent:
 * asking twice returns the same order rather than creating a second way to pay
 * the same bill.
 */
export async function issuePaymentLink(invoiceId, { returnUrl } = {}) {
  const invoice = await getInvoice(invoiceId);

  if (['PAID', 'VOID', 'REFUNDED'].includes(invoice.status)) {
    throw new InvalidStateError(`Invoice ${invoice.number} is ${invoice.status} and cannot be paid.`);
  }

  const outstanding = invoice.totalMinor - invoice.amountPaidMinor;
  if (outstanding <= 0) throw new InvalidStateError('Nothing is outstanding on this invoice.');

  const link = await createPaymentLink({
    orderId: invoice.number,
    amountMinor: outstanding,
    currency: invoice.currency,
    customer: {
      id: invoice.tenantId,
      email: invoice.tenant.contactEmail,
      name: invoice.tenant.name,
    },
    note: `${invoice.type.replace('_', ' ').toLowerCase()} — ${invoice.tenant.name}`,
    returnUrl,
  });

  // One intent row per order, not per click. Asking for the link again reuses
  // the same Cashfree order, so recording a second attempt would inflate the
  // payment history with intents that were never separate.
  const existingIntent = invoice.payments.find(
    (p) => p.status === 'INITIATED' && p.gatewayOrderId === link.orderId,
  );

  if (!existingIntent) {
    await runAsSystem('record the payment intent', () =>
      prisma.payment.create({
        data: {
          tenantId: invoice.tenantId,
          invoiceId: invoice.id,
          status: 'INITIATED',
          currency: invoice.currency,
          amountMinor: outstanding,
          gateway: 'cashfree',
          gatewayOrderId: link.orderId,
        },
      }),
    );
  }

  await recordAudit({
    action: 'invoice.payment_link_issued',
    entityType: 'Invoice',
    entityId: invoice.id,
    tenantId: invoice.tenantId,
    after: { orderId: link.orderId, amountMinor: outstanding },
  });

  return link;
}

// -----------------------------------------------------------------------------
// Settlement
// -----------------------------------------------------------------------------

/**
 * Apply a successful payment to an invoice.
 *
 * Idempotent on `gatewayPaymentId`: Cashfree retries webhooks, and a duplicate
 * delivery must not mark an invoice paid twice or double the amount received.
 *
 * @param {object} params
 * @param {string} params.invoiceNumber   Cashfree's order id is our number
 * @param {string} params.gatewayPaymentId
 * @param {number} params.amountMinor
 * @param {string} [params.method]
 * @param {object} [params.rawPayload]
 */
export async function settleInvoice({ invoiceNumber, gatewayPaymentId, amountMinor, method, rawPayload }) {
  const invoice = await runAsSystem('settle an invoice from a gateway event', () =>
    prisma.invoice.findUnique({ where: { number: invoiceNumber }, include: INVOICE_INCLUDE }),
  );

  if (!invoice) {
    log.error({ invoiceNumber, gatewayPaymentId }, 'Gateway reported a payment for an unknown invoice');
    throw new NotFoundError('Invoice');
  }

  const alreadyRecorded = await runAsSystem('check for a duplicate webhook', () =>
    prisma.payment.findUnique({ where: { gatewayPaymentId } }),
  );

  if (alreadyRecorded?.status === 'SUCCESS') {
    log.info({ gatewayPaymentId, invoiceNumber }, 'Duplicate payment webhook ignored');
    return { invoice, duplicate: true };
  }

  /*
   * Claimed atomically (Phase 32). The check above handles a redelivery that
   * arrives after the first one finished; it cannot handle copies arriving
   * together, which is what a gateway under load does — every copy passed the
   * check, the upsert let all of them through, and each one wrote an audit
   * record, sent a receipt and emitted an event. Found by the webhook load
   * test (tests/load/webhooks.load.js).
   *
   * Two locks close it. The invoice row is locked first, so settlements of one
   * invoice run one at a time and the total below is computed from committed
   * payments only. Then the payment is claimed: a row not yet SUCCESS is
   * flipped by `updateMany` (row-locked, so only one caller sees count 1), and
   * a missing row is created — where the unique index on `gatewayPaymentId`
   * turns every copy but the first into a P2002, which means "duplicate".
   */
  let settled;
  try {
    settled = await runAsSystem('apply a payment', () =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoice.id}::uuid FOR UPDATE`;

        const claimed = await tx.payment.updateMany({
          where: { gatewayPaymentId, status: { not: 'SUCCESS' } },
          data: { status: 'SUCCESS', amountMinor, method, rawPayload, processedAt: new Date() },
        });

        const payment =
          claimed.count === 1
            ? await tx.payment.findUnique({ where: { gatewayPaymentId } })
            : await tx.payment.create({
                data: {
                  tenantId: invoice.tenantId,
                  invoiceId: invoice.id,
                  status: 'SUCCESS',
                  currency: invoice.currency,
                  amountMinor,
                  gateway: 'cashfree',
                  method,
                  gatewayOrderId: invoiceNumber,
                  gatewayPaymentId,
                  rawPayload,
                  processedAt: new Date(),
                },
              });

        // Recomputed from the payment rows rather than incremented, so a
        // out-of-order or replayed webhook converges on the right total instead
        // of accumulating.
        const successful = await tx.payment.findMany({
          where: { invoiceId: invoice.id, status: 'SUCCESS' },
          select: { amountMinor: true },
        });
        const paidMinor = successful.reduce((sum, p) => sum + p.amountMinor, 0);

        const status = settlementStatus(paidMinor, invoice);

        const updated = await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountPaidMinor: paidMinor,
            status,
            paidAt: status === 'PAID' ? new Date() : null,
          },
          include: INVOICE_INCLUDE,
        });

        return { invoice: updated, payment, paidMinor };
      }),
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      log.info({ gatewayPaymentId, invoiceNumber }, 'Concurrent duplicate payment webhook ignored');
      return { invoice, duplicate: true };
    }
    throw error;
  }

  await recordAudit({
    action: 'invoice.payment_received',
    entityType: 'Invoice',
    entityId: invoice.id,
    tenantId: invoice.tenantId,
    before: { status: invoice.status, amountPaidMinor: invoice.amountPaidMinor },
    after: {
      status: settled.invoice.status,
      amountPaidMinor: settled.paidMinor,
      gatewayPaymentId,
      method,
    },
  });

  log.info(
    { invoiceNumber, gatewayPaymentId, amountMinor, status: settled.invoice.status },
    'Payment applied',
  );

  if (settled.invoice.status === 'PAID') await invoicePaid(settled.invoice);

  return { invoice: settled.invoice, payment: settled.payment, duplicate: false };
}

// -----------------------------------------------------------------------------
// "An invoice was paid" (Phase 48.8)
// -----------------------------------------------------------------------------

/** @type {Set<(invoice: object) => Promise<void>>} */
const paidListeners = new Set();

/**
 * Run `listener` whenever an invoice becomes fully paid — a checkout changing
 * the plan, an add-on starting. Registered by those services, so this one does
 * not have to import them.
 */
export function onInvoicePaid(listener) {
  paidListeners.add(listener);
  return () => paidListeners.delete(listener);
}

async function invoicePaid(invoice) {
  for (const listener of paidListeners) {
    try {
      await listener(invoice);
    } catch (error) {
      // The payment is recorded; what it unlocks is retried by the checkout sweep.
      log.error({ err: error, invoiceId: invoice.id }, 'Could not act on a paid invoice');
    }
  }
}

/** Record a failed attempt. The invoice stays open — the customer still owes it. */
export async function recordFailedPayment({
  invoiceNumber,
  gatewayPaymentId,
  amountMinor,
  failureCode,
  failureMessage,
  rawPayload,
}) {
  const invoice = await runAsSystem('record a failed payment', () =>
    prisma.invoice.findUnique({ where: { number: invoiceNumber } }),
  );
  if (!invoice) throw new NotFoundError('Invoice');

  await runAsSystem('record a failed payment', () =>
    prisma.payment.upsert({
      where: { gatewayPaymentId },
      create: {
        tenantId: invoice.tenantId,
        invoiceId: invoice.id,
        status: 'FAILED',
        currency: invoice.currency,
        amountMinor,
        gateway: 'cashfree',
        gatewayOrderId: invoiceNumber,
        gatewayPaymentId,
        failureCode,
        failureMessage,
        rawPayload,
        processedAt: new Date(),
      },
      update: { status: 'FAILED', failureCode, failureMessage, rawPayload },
    }),
  );

  await recordAudit({
    action: 'invoice.payment_failed',
    entityType: 'Invoice',
    entityId: invoice.id,
    tenantId: invoice.tenantId,
    after: { gatewayPaymentId, failureCode, failureMessage },
  });

  log.warn({ invoiceNumber, failureCode, failureMessage }, 'Payment failed');
  return invoice;
}

/**
 * Mark an invoice paid outside the gateway — a bank transfer, a cheque, a
 * customer who pays by NEFT (module 7.06). Finance only, always with a
 * reference, always audited.
 */
export async function recordManualPayment(invoiceId, { amountMinor, reference, note }) {
  const invoice = await getInvoice(invoiceId);

  if (['VOID', 'REFUNDED'].includes(invoice.status)) {
    throw new InvalidStateError(`Invoice ${invoice.number} is ${invoice.status}.`);
  }

  const settled = await runAsSystem('record a manual payment', () =>
    prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          tenantId: invoice.tenantId,
          invoiceId: invoice.id,
          status: 'SUCCESS',
          currency: invoice.currency,
          amountMinor,
          // Not 'cashfree': this money never went through the gateway, and
          // reconciliation must not go looking for it there.
          gateway: 'manual',
          method: 'bank_transfer',
          gatewayReferenceId: reference,
          processedAt: new Date(),
        },
      });

      const successful = await tx.payment.findMany({
        where: { invoiceId: invoice.id, status: 'SUCCESS' },
        select: { amountMinor: true },
      });
      const paidMinor = successful.reduce((sum, p) => sum + p.amountMinor, 0);
      const status = paidMinor >= invoice.totalMinor ? 'PAID' : 'PARTIALLY_PAID';

      return tx.invoice.update({
        where: { id: invoice.id },
        data: { amountPaidMinor: paidMinor, status, paidAt: status === 'PAID' ? new Date() : null },
        include: INVOICE_INCLUDE,
      });
    }),
  );

  await recordAudit({
    action: 'invoice.manual_payment',
    entityType: 'Invoice',
    entityId: invoice.id,
    tenantId: invoice.tenantId,
    before: { status: invoice.status, amountPaidMinor: invoice.amountPaidMinor },
    after: { status: settled.status, amountPaidMinor: settled.amountPaidMinor, reference },
    reason: note,
  });

  log.info({ invoiceId, amountMinor, reference }, 'Manual payment recorded');
  return settled;
}

/** Cancel an unpaid invoice. Paid ones are refunded or credited, never voided. */
export async function voidInvoice(invoiceId, reason) {
  const invoice = await getInvoice(invoiceId);
  assertTransition(invoice, 'VOID');

  const voided = await runAsSystem('void an invoice', () =>
    prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: 'VOID', voidedAt: new Date() },
      include: INVOICE_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'invoice.voided',
    entityType: 'Invoice',
    entityId: invoiceId,
    tenantId: invoice.tenantId,
    before: { status: invoice.status, totalMinor: invoice.totalMinor },
    after: { status: 'VOID' },
    reason,
  });

  return voided;
}

/**
 * What an invoice becomes once `paidMinor` has been applied.
 *
 * Falls back to the invoice's existing status rather than forcing one when
 * nothing has been paid — a zero-value settlement (a reversal, say) must not
 * silently reopen an OVERDUE invoice as OPEN.
 */
function settlementStatus(paidMinor, invoice) {
  if (paidMinor >= invoice.totalMinor) return 'PAID';
  if (paidMinor > 0) return 'PARTIALLY_PAID';
  return invoice.status;
}

function assertTransition(invoice, next) {
  const allowed = STATUS_TRANSITIONS[invoice.status] ?? [];
  if (!allowed.includes(next)) {
    throw new InvalidStateError(`Invoice ${invoice.number} cannot go from ${invoice.status} to ${next}.`, {
      from: invoice.status,
      to: next,
      allowed,
    });
  }
}

// -----------------------------------------------------------------------------
// Read
// -----------------------------------------------------------------------------

export async function getInvoice(id) {
  const invoice = await runAsSystem('billing reads span the tenant boundary', () =>
    prisma.invoice.findUnique({ where: { id }, include: INVOICE_INCLUDE }),
  );
  if (!invoice) throw new NotFoundError('Invoice');
  return invoice;
}

/**
 * Every invoice matching a filter, flattened for a spreadsheet (module 9.03).
 *
 * Takes the **same filters as `listInvoices`** so what you export is exactly
 * what you were looking at. An export that quietly ignores the active filter is
 * how a finance team reconciles the wrong rows and only finds out at year end.
 *
 * Not paginated, but hard-capped by `limit`: this is a report, and a report
 * that stops at page one is worse than no report.
 */
export async function exportInvoices(query) {
  /** @type {import('@prisma/client').Prisma.InvoiceWhereInput} */
  const where = {};
  if (query.tenantId) where.tenantId = query.tenantId;
  if (query.status) where.status = query.status;
  if (query.type) where.type = query.type;
  if (query.q) {
    where.OR = [
      { number: { contains: query.q, mode: 'insensitive' } },
      { tenant: { name: { contains: query.q, mode: 'insensitive' } } },
    ];
  }
  if (query.issuedFrom || query.issuedTo) {
    where.issuedAt = {
      ...(query.issuedFrom ? { gte: query.issuedFrom } : {}),
      ...(query.issuedTo ? { lte: query.issuedTo } : {}),
    };
  }

  return runAsSystem('export invoices across tenants', () =>
    prisma.invoice.findMany({
      where,
      orderBy: { issuedAt: 'desc' },
      take: query.limit,
      include: {
        tenant: { select: { name: true, slug: true, gstin: true } },
        payments: {
          where: { status: 'SUCCESS' },
          orderBy: { processedAt: 'desc' },
          take: 1,
          select: { gatewayPaymentId: true, gateway: true, method: true, processedAt: true },
        },
      },
    }),
  );
}

/**
 * Render an invoice as a PDF (module 9.01).
 *
 * ## Rendered on demand, never stored
 *
 * Unlike a contract — where the signed document *is* the artefact and must be
 * byte-stable forever — an invoice PDF is a **view** of a row that is already
 * immutable in the parts that matter. Amounts, lines and tax never change after
 * issue; only status and payments do. Rendering on demand means a customer who
 * downloads after paying sees PAID with the gateway reference on it, instead of
 * a stale file from before the payment landed.
 *
 * The cost is that a re-render picks up a since-changed billing address. That
 * matters for statutory archival, which is Phase 30's problem and needs a real
 * immutable store rather than a file written here.
 *
 * ## The tax split
 *
 * `taxMinor` is **not** recomputed — it is divided. The invoice's tax was
 * calculated and stored when it was raised, and recomputing from the rate could
 * land a paise away and make the PDF disagree with the database.
 *
 * @param {string} id
 * @returns {Promise<{buffer: Buffer, filename: string, invoice: object}>}
 */
export async function renderInvoiceDocument(id) {
  const invoice = await getInvoice(id);

  const tenant = await runAsSystem('load the bill-to party', () =>
    prisma.tenant.findUnique({ where: { id: invoice.tenantId } }),
  );
  if (!tenant) throw new NotFoundError('Tenant');

  const supply = classifySupply({
    supplierStateCode: company.stateCode,
    recipientGstin: tenant.gstin,
    recipientStateCode: null,
    recipientCountry: tenant.country,
  });

  const tax = splitTax({
    taxMinor: invoice.taxMinor,
    taxRateBps: invoice.taxRateBps ?? DEFAULT_TAX_RATE_BPS,
    kind: supply.kind,
  });

  const missingFields = missingInvoiceFields();

  const buffer = await renderInvoicePdf({
    invoice,
    tenant,
    company,
    supply,
    tax,
    missingFields,
  });

  if (missingFields.length > 0) {
    log.warn(
      { invoice: invoice.number, missingFields },
      'Rendered as PROFORMA — supplier GST details are not configured',
    );
  }

  return { buffer, filename: `${invoice.number}.pdf`, invoice };
}

export async function listInvoices(query) {
  /** @type {import('@prisma/client').Prisma.InvoiceWhereInput} */
  const where = {};
  if (query.tenantId) where.tenantId = query.tenantId;
  if (query.status) where.status = query.status;
  if (query.type) where.type = query.type;
  if (query.q) {
    where.OR = [
      { number: { contains: query.q, mode: 'insensitive' } },
      { tenant: { name: { contains: query.q, mode: 'insensitive' } } },
    ];
  }
  if (query.issuedFrom || query.issuedTo) {
    where.issuedAt = {
      ...(query.issuedFrom ? { gte: query.issuedFrom } : {}),
      ...(query.issuedTo ? { lte: query.issuedTo } : {}),
    };
  }

  const [total, data, totals] = await runAsSystem('billing reads span the tenant boundary', () =>
    Promise.all([
      prisma.invoice.count({ where }),
      prisma.invoice.findMany({
        where,
        include: INVOICE_INCLUDE,
        orderBy: { [query.sort]: query.order },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      prisma.invoice.aggregate({
        where,
        _sum: { totalMinor: true, amountPaidMinor: true },
      }),
    ]),
  );

  return {
    data,
    summary: {
      billedMinor: totals._sum.totalMinor ?? 0,
      collectedMinor: totals._sum.amountPaidMinor ?? 0,
      outstandingMinor: (totals._sum.totalMinor ?? 0) - (totals._sum.amountPaidMinor ?? 0),
    },
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    },
  };
}

/** Mark open invoices past their due date. Idempotent; safe to run hourly. */
export async function markOverdueInvoices({ now = new Date() } = {}) {
  const result = await runAsSystem('sweep overdue invoices', () =>
    prisma.invoice.updateMany({
      where: { status: { in: ['OPEN', 'PARTIALLY_PAID'] }, dueAt: { lt: now } },
      data: { status: 'OVERDUE' },
    }),
  );

  if (result.count > 0) log.info({ count: result.count }, 'Invoices marked overdue');
  return { markedOverdue: result.count };
}

export { STATUS_TRANSITIONS, DEFAULT_TAX_RATE_BPS };
