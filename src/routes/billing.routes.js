import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../lib/async-handler.js';
import { ForbiddenError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import { invoiceIdParam } from '../schemas/billing.schemas.js';
import {
  cancelSubscriptionSchema,
  changeSubscriptionPlanSchema,
  resumeSubscriptionSchema,
} from '../schemas/subscription.schemas.js';
import { getCheckout, startAddOnCheckout, startCheckout } from '../services/checkout.service.js';
import { cancelWorkspaceAddOn, workspaceAddOns } from '../services/add-on.service.js';
import { getCreditBalance, listCreditEntries } from '../services/credit.service.js';
import { createLimiter } from '../middleware/rate-limit.middleware.js';
import { getInvoice, issuePaymentLink, renderInvoiceDocument } from '../services/invoice.service.js';
import { calculateOverage } from '../services/overage.service.js';
import {
  cancelSubscription,
  changePlan,
  getLiveSubscription,
  resumeSubscription,
} from '../services/subscription.service.js';

const router = Router();

/**
 * The customer's own billing view (spec §6, "Billing — tenant-facing").
 *
 * Owner only. Per the roles matrix an Editor works on content and a Developer
 * on integrations; neither needs to see what the company pays, and invoices
 * carry negotiated pricing that is not everyone's business.
 *
 * Every read is filtered by the tenant isolation layer, so a customer cannot
 * reach another company's invoice even by guessing an id — but the ownership
 * check below is explicit anyway, because "the layer will catch it" is not a
 * reason to write code that relies on being caught.
 */
router.use(identify, requireTenantUser);

router.get(
  '/invoices',
  requireTenantPermission('billing:read'),
  asyncHandler(async (req, res) => {
    const invoices = await prisma.invoice.findMany({
      where: { tenantId: req.auth.tenantId, status: { not: 'DRAFT' } },
      include: { lineItems: true },
      orderBy: { issuedAt: 'desc' },
      take: 100,
    });

    res.json({
      data: invoices.map(present),
      summary: {
        outstandingMinor: invoices
          .filter((i) => ['OPEN', 'PARTIALLY_PAID', 'OVERDUE'].includes(i.status))
          .reduce((sum, i) => sum + (i.totalMinor - i.amountPaidMinor), 0),
      },
    });
  }),
);

router.get(
  '/invoices/:id',
  requireTenantPermission('billing:read'),
  validate({ params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    const invoice = await getInvoice(req.params.id);
    assertOwnInvoice(invoice, req.auth.tenantId);
    res.json({ data: present(invoice) });
  }),
);

/**
 * The customer's own invoice PDF (module 9.02).
 *
 * `assertOwnInvoice` below is **load-bearing, not belt-and-braces**:
 * `renderInvoiceDocument` runs under `runAsSystem`, so the tenant isolation
 * layer is not filtering this call. Without the check, a customer who guesses
 * an invoice id downloads another company's invoice — complete with their
 * legal name, address, GSTIN and what they pay.
 */
router.get(
  '/invoices/:id/pdf',
  requireTenantPermission('billing:read'),
  validate({ params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    const invoice = await getInvoice(req.params.id);
    assertOwnInvoice(invoice, req.auth.tenantId);

    const { buffer, filename } = await renderInvoiceDocument(req.params.id);

    res.setHeader('Content-Type', 'application/pdf');
    // Without nosniff a browser may decide a malformed PDF is HTML and render
    // it in our origin, turning a document endpoint into stored XSS.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${req.query.download === 'true' ? 'attachment' : 'inline'}; filename="${filename}"`,
    );
    res.send(buffer);
  }),
);

router.post(
  '/invoices/:id/pay',
  requireTenantPermission('billing:manage'),
  validate({ body: noBody, params: invoiceIdParam }),
  asyncHandler(async (req, res) => {
    const invoice = await getInvoice(req.params.id);
    assertOwnInvoice(invoice, req.auth.tenantId);

    // Returns a Cashfree-hosted checkout URL. The customer's card details go
    // to Cashfree and never touch this platform (module 7.08).
    res.json({ data: await issuePaymentLink(req.params.id) });
  }),
);

// -----------------------------------------------------------------------------
// Checkout (Phase 48.8): buy a plan through Cashfree
// -----------------------------------------------------------------------------

const checkoutLimiter = createLimiter({
  windowMs: 10 * 60_000,
  limit: 10,
  prefix: 'rl:checkout:',
  keyGenerator: (req) => `checkout:${req.auth?.tenantId ?? req.ip}`,
});
const checkoutSchema = z
  .object({ planId: z.string().uuid(), billingCycle: z.enum(['MONTHLY', 'YEARLY']).default('MONTHLY') })
  .strict();
const checkoutIdParam = z.object({ id: z.string().uuid() });

/**
 * The amount is computed here from the plan; the body carries only a plan and
 * a cycle. Returns the hosted checkout to open, or `status: 'DONE'` when no
 * payment is needed (a downgrade is scheduled; credit covered it).
 */
router.post(
  '/checkout',
  requireTenantPermission('billing:manage'),
  checkoutLimiter,
  validate({ body: checkoutSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await startCheckout(req.auth.tenantId, req.body, { userId: req.auth.userId }) });
  }),
);

/** Phase 48.15: add-ons — what can be bought, what this workspace has. */
router.get(
  '/add-ons',
  requireTenantPermission('billing:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await workspaceAddOns(req.auth.tenantId) });
  }),
);

router.post(
  '/add-ons/checkout',
  requireTenantPermission('billing:manage'),
  checkoutLimiter,
  validate({ body: z.object({ addOnId: z.string().uuid(), quantity: z.coerce.number().int().min(1).max(20).default(1) }).strict() }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await startAddOnCheckout(req.auth.tenantId, req.body, { userId: req.auth.userId }) });
  }),
);

router.post(
  '/add-ons/:id/cancel',
  requireTenantPermission('billing:manage'),
  validate({ params: checkoutIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await cancelWorkspaceAddOn(req.auth.tenantId, req.params.id) });
  }),
);

/** The page Cashfree returns to polls this until the payment is confirmed. */
router.get(
  '/checkout/:id',
  requireTenantPermission('billing:read'),
  validate({ params: checkoutIdParam }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await getCheckout(req.auth.tenantId, req.params.id) });
  }),
);

// -----------------------------------------------------------------------------
// Subscription self-service (Phase 8, modules 8.02 / 8.05)
// -----------------------------------------------------------------------------

router.get(
  '/subscription',
  requireTenantPermission('billing:read'),
  asyncHandler(async (req, res) => {
    const subscription = await getLiveSubscription(req.auth.tenantId);
    const [creditBalanceMinor, overage] = await Promise.all([
      getCreditBalance(req.auth.tenantId),
      calculateOverage({
        tenantId: req.auth.tenantId,
        planVersion: subscription.planVersion,
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
      }),
    ]);

    res.json({
      data: {
        id: subscription.id,
        status: subscription.status,
        plan: { id: subscription.plan.id, key: subscription.plan.key, name: subscription.plan.name },
        billingCycle: subscription.billingCycle,
        currency: subscription.currency,
        amountMinor: subscription.amountMinor,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        trialEndsAt: subscription.trialEndsAt,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        // Surfaced so the customer sees a scheduled downgrade sitting there
        // rather than being surprised by it at the next renewal.
        pendingChange: subscription.pendingPlanId
          ? {
              planId: subscription.pendingPlanId,
              amountMinor: subscription.pendingAmountMinor,
              billingCycle: subscription.pendingBillingCycle,
              effectiveAt: subscription.pendingChangeAt,
            }
          : null,
        creditBalanceMinor,
        // What they are running up *so far* this period. Advisory, not a bill:
        // the invoice is only raised once the period closes.
        currentOverage: { totalMinor: overage.totalMinor, lines: overage.lines },
      },
    });
  }),
);

router.post(
  '/subscription/change-plan',
  requireTenantPermission('billing:manage'),
  validate({ body: changeSubscriptionPlanSchema }),
  asyncHandler(async (req, res) => {
    const result = await changePlan(req.auth.tenantId, req.body);

    res.json({
      data: {
        effective: result.effective,
        effectiveAt: result.effectiveAt ?? null,
        proration: result.proration,
        invoice: result.invoice ? { number: result.invoice.number, id: result.invoice.id } : null,
        creditNote: result.creditNote ? { number: result.creditNote.number } : null,
      },
    });
  }),
);

/**
 * A customer cancelling their own subscription **never** ends service today.
 *
 * `immediate` is not accepted on this route at all — not defaulted to false,
 * absent — so no client bug and no crafted request can make a customer lose
 * access they have already paid for. Ending service now is an admin action with
 * a credit note attached; see `admin/subscriptions.routes.js`.
 */
router.post(
  '/subscription/cancel',
  requireTenantPermission('billing:manage'),
  validate({ body: cancelSubscriptionSchema }),
  asyncHandler(async (req, res) => {
    const result = await cancelSubscription(req.auth.tenantId, {
      reason: req.body.reason,
      feedback: req.body.feedback,
      immediate: false,
    });

    res.json({
      data: {
        status: result.subscription.status,
        endsAt: result.endsAt,
        message: 'Your subscription is cancelled. You keep full access until the date shown.',
      },
    });
  }),
);

router.post(
  '/subscription/resume',
  requireTenantPermission('billing:manage'),
  validate({ body: resumeSubscriptionSchema }),
  asyncHandler(async (req, res) => {
    const subscription = await resumeSubscription(req.auth.tenantId, req.body);
    res.json({
      data: { status: subscription.status, currentPeriodEnd: subscription.currentPeriodEnd },
    });
  }),
);

router.get(
  '/credits',
  requireTenantPermission('billing:read'),
  asyncHandler(async (req, res) => {
    const [balanceMinor, entries] = await Promise.all([
      getCreditBalance(req.auth.tenantId),
      listCreditEntries(req.auth.tenantId),
    ]);

    res.json({
      data: {
        balanceMinor,
        entries: entries.map((e) => ({
          id: e.id,
          amountMinor: e.amountMinor,
          reason: e.reason,
          createdAt: e.createdAt,
        })),
      },
    });
  }),
);

/**
 * `getInvoice` runs under `runAsSystem` because billing spans tenants
 * internally, which means the isolation layer is *not* filtering it here. This
 * check is therefore load-bearing, not belt-and-braces.
 */
function assertOwnInvoice(invoice, tenantId) {
  if (invoice.tenantId !== tenantId) {
    throw new ForbiddenError('That invoice does not belong to this workspace.');
  }
}

/** A customer sees the bill, not the gateway plumbing behind it. */
function present(invoice) {
  return {
    id: invoice.id,
    number: invoice.number,
    type: invoice.type,
    status: invoice.status,
    currency: invoice.currency,
    subtotalMinor: invoice.subtotalMinor,
    discountMinor: invoice.discountMinor,
    taxMinor: invoice.taxMinor,
    taxRateBps: invoice.taxRateBps,
    totalMinor: invoice.totalMinor,
    amountPaidMinor: invoice.amountPaidMinor,
    outstandingMinor: invoice.totalMinor - invoice.amountPaidMinor,
    issuedAt: invoice.issuedAt,
    dueAt: invoice.dueAt,
    paidAt: invoice.paidAt,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
    lineItems: (invoice.lineItems ?? []).map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unitAmountMinor: line.unitAmountMinor,
      amountMinor: line.amountMinor,
      // Usage lines name their metric, so the page can link to the explorer (48.18).
      metric: line.metadata?.metric ?? null,
      limitKey: line.metadata?.limitKey ?? null,
    })),
  };
}

export default router;
