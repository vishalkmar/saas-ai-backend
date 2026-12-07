import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { csvMoney, toCsv } from '../../lib/csv.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { auditAction, jobName } from '../../middleware/audit.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import {
  createInvoiceSchema,
  invoiceIdParam,
  listInvoicesQuerySchema,
  manualPaymentSchema,
  paymentIdParam,
  refundSchema,
  voidInvoiceSchema,
} from '../../schemas/billing.schemas.js';
import { exportInvoicesQuerySchema } from '../../schemas/revenue.schemas.js';
import {
  refundPayment,
  runDunningSweep,
  runReconciliation,
  runRecurringBilling,
} from '../../services/billing.service.js';
import {
  createInvoice,
  exportInvoices,
  getInvoice,
  issuePaymentLink,
  listInvoices,
  markOverdueInvoices,
  recordManualPayment,
  renderInvoiceDocument,
  voidInvoice,
} from '../../services/invoice.service.js';

const router = Router();

/**
 * Admin billing (spec §6, "Admin — Billing").
 *
 * **Finance owns the money.** Sales and Support can read invoices — a customer
 * asking "did my payment go through?" is a support call — but only Finance can
 * raise a charge, record a payment, refund, or void. Super Admin passes every
 * check implicitly, which is the break-glass path.
 */
router.use(identify, requireAdmin);

// --- jobs, declared before /:id ---------------------------------------------
// All three default to a dry run: the destructive or money-moving version
// should be something an operator opts into after seeing what it would do.

router.post(
  '/jobs/recurring-billing',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('invoices:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json(await runRecurringBilling({ dryRun: req.query.dryRun !== 'false' }));
  }),
);

router.post(
  '/jobs/dunning-sweep',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('invoices:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json(await runDunningSweep({ dryRun: req.query.dryRun !== 'false' }));
  }),
);

router.post(
  '/jobs/reconciliation',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('invoices:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json(
      await runReconciliation({
        dryRun: req.query.dryRun !== 'false',
        sinceDays: Number(req.query.sinceDays ?? 7),
      }),
    );
  }),
);

router.post(
  '/jobs/mark-overdue',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('invoices:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json(await markOverdueInvoices());
  }),
);

// --- invoices ----------------------------------------------------------------

router.get(
  '/invoices',
  can('invoices:read'),
  validate({ query: listInvoicesQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listInvoices(req.query));
  }),
);

/**
 * CSV export (module 9.03). Declared before `/invoices/:id` — Express matches
 * in order, and a literal path after a parameterised one is unreachable.
 *
 * One row per invoice, with the latest gateway reference on it: that reference
 * is what ends a "we paid this" conversation, and having to open each invoice
 * to find it defeats the point of an export.
 */
router.get(
  '/invoices/export',
  can('invoices:export'),
  validate({ query: exportInvoicesQuerySchema }),
  asyncHandler(async (req, res) => {
    const invoices = await exportInvoices(req.query);

    const csv = toCsv(
      [
        { label: 'Invoice number', map: (i) => i.number },
        { label: 'Status', map: (i) => i.status },
        { label: 'Type', map: (i) => i.type },
        { label: 'Customer', map: (i) => i.tenant?.name },
        { label: 'Customer slug', map: (i) => i.tenant?.slug },
        { label: 'Customer GSTIN', map: (i) => i.tenant?.gstin },
        { label: 'Currency', map: (i) => i.currency },
        { label: 'Subtotal', map: (i) => csvMoney(i.subtotalMinor) },
        { label: 'Discount', map: (i) => csvMoney(i.discountMinor) },
        { label: 'Tax', map: (i) => csvMoney(i.taxMinor) },
        { label: 'Tax rate %', map: (i) => ((i.taxRateBps ?? 0) / 100).toFixed(2) },
        { label: 'Total', map: (i) => csvMoney(i.totalMinor) },
        { label: 'Paid', map: (i) => csvMoney(i.amountPaidMinor) },
        { label: 'Outstanding', map: (i) => csvMoney(i.totalMinor - i.amountPaidMinor) },
        { label: 'Issued', map: (i) => isoDate(i.issuedAt) },
        { label: 'Due', map: (i) => isoDate(i.dueAt) },
        { label: 'Paid on', map: (i) => isoDate(i.paidAt) },
        { label: 'Period start', map: (i) => isoDate(i.periodStart) },
        { label: 'Period end', map: (i) => isoDate(i.periodEnd) },
        { label: 'Gateway', map: (i) => i.payments[0]?.gateway },
        { label: 'Payment reference', map: (i) => i.payments[0]?.gatewayPaymentId },
        { label: 'Method', map: (i) => i.payments[0]?.method },
      ],
      invoices,
    );

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="invoices-${stamp}.csv"`);
    res.send(csv);
  }),
);

/** The PDF, rendered on demand — see `renderInvoiceDocument` for why. */
router.get(
  '/invoices/:id/pdf',
  can('invoices:read'),
  validate({ params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    const { buffer, filename } = await renderInvoiceDocument(req.params.id);
    sendPdf(res, buffer, filename, req.query.download === 'true');
  }),
);

router.post(
  '/invoices',
  can('invoices:create'),
  validate({ body: createInvoiceSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createInvoice(req.body) });
  }),
);

router.get(
  '/invoices/:id',
  can('invoices:read'),
  validate({ params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getInvoice(req.params.id) });
  }),
);

router.post(
  '/invoices/:id/payment-link',
  can('invoices:collect'),
  validate({ body: noBody, params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    // A hosted-checkout link. No card details ever reach this platform.
    res.json({ data: await issuePaymentLink(req.params.id) });
  }),
);

router.post(
  '/invoices/:id/manual-payment',
  can('invoices:collect'),
  validate({ params: invoiceIdParam, body: manualPaymentSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await recordManualPayment(req.params.id, req.body) });
  }),
);

router.post(
  '/invoices/:id/void',
  can('invoices:void'),
  validate({ params: invoiceIdParam, body: voidInvoiceSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await voidInvoice(req.params.id, req.body.reason) });
  }),
);

// --- refunds -----------------------------------------------------------------

router.post(
  '/payments/:id/refund',
  can('invoices:refund'),
  validate({ params: paymentIdParam, body: refundSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await refundPayment(req.params.id, { ...req.body, initiatedById: req.auth.userId }),
    });
  }),
);

/**
 * `inline` opens in the browser's viewer, `attachment` downloads.
 *
 * `X-Content-Type-Options: nosniff` matters here specifically: without it a
 * browser may sniff the bytes, decide a malformed PDF is HTML, and render it in
 * our origin — turning a document endpoint into stored XSS.
 */
function sendPdf(res, buffer, filename, download) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename}"`);
  res.send(buffer);
}

function isoDate(value) {
  return value ? new Date(value).toISOString().slice(0, 10) : '';
}

export default router;
