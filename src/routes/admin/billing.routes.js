import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminRole } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import {
  createInvoiceSchema,
  invoiceIdParam,
  listInvoicesQuerySchema,
  manualPaymentSchema,
  paymentIdParam,
  refundSchema,
  voidInvoiceSchema,
} from '../../schemas/billing.schemas.js';
import {
  refundPayment,
  runDunningSweep,
  runReconciliation,
  runRecurringBilling,
} from '../../services/billing.service.js';
import {
  createInvoice,
  getInvoice,
  issuePaymentLink,
  listInvoices,
  markOverdueInvoices,
  recordManualPayment,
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

const canRead = requireAdminRole('FINANCE_ADMIN', 'SALES', 'SUPPORT_AGENT');
const canMoveMoney = requireAdminRole('FINANCE_ADMIN');

// --- jobs, declared before /:id ---------------------------------------------
// All three default to a dry run: the destructive or money-moving version
// should be something an operator opts into after seeing what it would do.

router.post(
  '/jobs/recurring-billing',
  canMoveMoney,
  asyncHandler(async (req, res) => {
    res.json(await runRecurringBilling({ dryRun: req.query.dryRun !== 'false' }));
  }),
);

router.post(
  '/jobs/dunning-sweep',
  canMoveMoney,
  asyncHandler(async (req, res) => {
    res.json(await runDunningSweep({ dryRun: req.query.dryRun !== 'false' }));
  }),
);

router.post(
  '/jobs/reconciliation',
  canMoveMoney,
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
  canMoveMoney,
  asyncHandler(async (req, res) => {
    res.json(await markOverdueInvoices());
  }),
);

// --- invoices ----------------------------------------------------------------

router.get(
  '/invoices',
  canRead,
  validate({ query: listInvoicesQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listInvoices(req.query));
  }),
);

router.post(
  '/invoices',
  canMoveMoney,
  validate({ body: createInvoiceSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createInvoice(req.body) });
  }),
);

router.get(
  '/invoices/:id',
  canRead,
  validate({ params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getInvoice(req.params.id) });
  }),
);

router.post(
  '/invoices/:id/payment-link',
  canMoveMoney,
  validate({ params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    // A hosted-checkout link. No card details ever reach this platform.
    res.json({ data: await issuePaymentLink(req.params.id) });
  }),
);

router.post(
  '/invoices/:id/manual-payment',
  canMoveMoney,
  validate({ params: invoiceIdParam, body: manualPaymentSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await recordManualPayment(req.params.id, req.body) });
  }),
);

router.post(
  '/invoices/:id/void',
  canMoveMoney,
  validate({ params: invoiceIdParam, body: voidInvoiceSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await voidInvoice(req.params.id, req.body.reason) });
  }),
);

// --- refunds -----------------------------------------------------------------

router.post(
  '/payments/:id/refund',
  canMoveMoney,
  validate({ params: paymentIdParam, body: refundSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await refundPayment(req.params.id, { ...req.body, initiatedById: req.auth.userId }),
    });
  }),
);

export default router;
