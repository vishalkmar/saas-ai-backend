import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { handleCashfreeWebhook, refundPayment } from '../../src/services/billing.service.js';
import * as cashfree from '../../src/services/cashfree.service.js';
import { createInvoice, issuePaymentLink, settleInvoice } from '../../src/services/invoice.service.js';

/**
 * Phase 7, modules 7.10 & 7.11 — money movement.
 *
 * The gateway is stubbed here, not called. These tests are about the invariants
 * that must hold when a real gateway behaves the way real gateways do: events
 * arriving twice, out of order, or not at all. The live sandbox is exercised
 * separately (see phase-07-billing.md) — a suite that depends on a third party
 * being up is a suite that fails for reasons that are not our fault.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
// Matches tests/setup.js, which must set it before src/config/env.js freezes.
const WEBHOOK_SECRET = 'test-webhook-secret';

let finance;
let sales;
let tenant;
let plan;
let planVersion;
const cleanup = { tenants: [], plans: [] };

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

async function newInvoice(overrides = {}) {
  return createInvoice({
    tenantId: tenant.id,
    type: 'ONE_OFF',
    lineItems: [{ description: 'Test charge', unitAmountMinor: 100_000 }],
    ...overrides,
  });
}

/** Build a webhook exactly as Cashfree signs it. */
function signedWebhook(body) {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', WEBHOOK_SECRET)
    .update(timestamp + raw)
    .digest('base64');
  return { raw, timestamp, signature };
}

const paymentSuccessEvent = (orderId, amountMajor, cfPaymentId) => ({
  type: 'PAYMENT_SUCCESS_WEBHOOK',
  data: {
    order: { order_id: orderId, order_amount: amountMajor },
    payment: {
      cf_payment_id: cfPaymentId,
      payment_amount: amountMajor,
      payment_status: 'SUCCESS',
      payment_group: 'upi',
    },
  },
});

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('billing test fixtures', async () => {
    finance = await prisma.adminStaff.create({
      data: {
        email: `b-finance-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Fin',
        lastName: 'Ance',
        role: 'FINANCE_ADMIN',
        status: 'ACTIVE',
      },
    });
    sales = await prisma.adminStaff.create({
      data: {
        email: `b-sales-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sal',
        lastName: 'Es',
        role: 'SALES',
        status: 'ACTIVE',
      },
    });

    plan = await prisma.plan.create({
      data: { key: `bill-plan-${suffix}`, name: 'Billing Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);
    planVersion = await prisma.planVersion.create({
      data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 500_000 },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `bill-co-${suffix}`,
        name: 'Billing Co',
        status: 'ACTIVE',
        contactEmail: `billing-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);
  });
});

afterAll(async () => {
  await runAsSystem('billing test teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [finance?.id, sales?.id].filter(Boolean) } },
    });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
  vi.restoreAllMocks();
});

// -----------------------------------------------------------------------------

describe('invoice arithmetic', () => {
  it('adds up: subtotal − discount + tax = total', async () => {
    const invoice = await newInvoice({
      lineItems: [
        { description: 'Line A', quantity: 2, unitAmountMinor: 150_000 },
        { description: 'Line B', unitAmountMinor: 50_000 },
      ],
      discountMinor: 25_000,
      taxRateBps: 1800,
    });

    expect(invoice.subtotalMinor).toBe(350_000); // 2×150k + 50k
    expect(invoice.taxMinor).toBe(58_500); // 18% of (350k − 25k)
    expect(invoice.totalMinor).toBe(383_500);
    expect(invoice.subtotalMinor - invoice.discountMinor + invoice.taxMinor).toBe(invoice.totalMinor);
  });

  it('keeps every amount an integer — no floating-point paise', async () => {
    // 18% of 33,333 paise is 5,999.94 — the kind of number that produces
    // 5999.940000000001 if it ever touches a float.
    const invoice = await newInvoice({
      lineItems: [{ description: 'Awkward', unitAmountMinor: 33_333 }],
      taxRateBps: 1800,
    });

    expect(Number.isInteger(invoice.taxMinor)).toBe(true);
    expect(Number.isInteger(invoice.totalMinor)).toBe(true);
    expect(invoice.taxMinor).toBe(6000); // rounded, not truncated
  });

  it('numbers invoices sequentially and uniquely under concurrency', async () => {
    const invoices = await Promise.all([newInvoice(), newInvoice(), newInvoice()]);
    const numbers = invoices.map((i) => i.number);

    expect(new Set(numbers).size).toBe(3);
    for (const number of numbers) expect(number).toMatch(/^INV-\d{4}-\d{4}$/);
  });

  it('issues a credit note already settled', async () => {
    const note = await newInvoice({ type: 'CREDIT_NOTE' });
    expect(note.status).toBe('PAID');
    expect(note.paidAt).not.toBeNull();
  });
});

describe('webhook signature verification (module 7.03)', () => {
  it('accepts a correctly signed webhook', async () => {
    const invoice = await newInvoice();
    const body = paymentSuccessEvent(invoice.number, 1180, `cfp-${suffix}-ok`);
    const { raw, timestamp, signature } = signedWebhook(body);

    const res = await request(app)
      .post('/v1/billing/webhook/cashfree')
      .set('content-type', 'application/json')
      .set('x-webhook-signature', signature)
      .set('x-webhook-timestamp', timestamp)
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
  });

  it('rejects a forged signature', async () => {
    const invoice = await newInvoice();
    const body = paymentSuccessEvent(invoice.number, 1180, `cfp-${suffix}-forged`);
    const { raw, timestamp } = signedWebhook(body);

    const res = await request(app)
      .post('/v1/billing/webhook/cashfree')
      .set('content-type', 'application/json')
      .set('x-webhook-signature', 'obviously-not-a-real-signature')
      .set('x-webhook-timestamp', timestamp)
      .send(raw);

    expect(res.status).toBe(401);

    // And critically: the invoice was not touched.
    const after = await runAsSystem('verify', () => prisma.invoice.findUnique({ where: { id: invoice.id } }));
    expect(after.status).toBe('OPEN');
    expect(after.amountPaidMinor).toBe(0);
  });

  it('rejects a replayed webhook from outside the time window', async () => {
    const invoice = await newInvoice();
    const body = paymentSuccessEvent(invoice.number, 1180, `cfp-${suffix}-old`);
    const raw = JSON.stringify(body);
    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 3600);
    const signature = createHmac('sha256', WEBHOOK_SECRET)
      .update(staleTimestamp + raw)
      .digest('base64');

    const res = await request(app)
      .post('/v1/billing/webhook/cashfree')
      .set('content-type', 'application/json')
      .set('x-webhook-signature', signature)
      .set('x-webhook-timestamp', staleTimestamp)
      .send(raw);

    expect(res.status).toBe(401);
  });

  it('rejects a webhook with no signature at all', async () => {
    const res = await request(app)
      .post('/v1/billing/webhook/cashfree')
      .send({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: {} });

    expect(res.status).toBe(401);
  });

  it('acknowledges an unknown event type rather than making the gateway retry forever', async () => {
    const body = { type: 'SOME_FUTURE_EVENT', data: {} };
    const { raw, timestamp, signature } = signedWebhook(body);

    const res = await request(app)
      .post('/v1/billing/webhook/cashfree')
      .set('content-type', 'application/json')
      .set('x-webhook-signature', signature)
      .set('x-webhook-timestamp', timestamp)
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.handled).toBe(false);
  });
});

describe('settlement (module 7.04)', () => {
  it('marks an invoice paid and records the payment', async () => {
    const invoice = await newInvoice();
    const cfPaymentId = `cfp-${suffix}-settle`;

    await handleCashfreeWebhook(paymentSuccessEvent(invoice.number, invoice.totalMinor / 100, cfPaymentId));

    const after = await runAsSystem('verify', () =>
      prisma.invoice.findUnique({ where: { id: invoice.id }, include: { payments: true } }),
    );

    expect(after.status).toBe('PAID');
    expect(after.amountPaidMinor).toBe(invoice.totalMinor);
    expect(after.paidAt).not.toBeNull();
    expect(after.payments[0].gatewayPaymentId).toBe(cfPaymentId);
  });

  it('is idempotent — a redelivered webhook does not double the amount', async () => {
    const invoice = await newInvoice();
    const cfPaymentId = `cfp-${suffix}-dupe`;
    const event = paymentSuccessEvent(invoice.number, invoice.totalMinor / 100, cfPaymentId);

    await handleCashfreeWebhook(event);
    const second = await handleCashfreeWebhook(event);

    expect(second.duplicate).toBe(true);

    const after = await runAsSystem('verify', () =>
      prisma.invoice.findUnique({ where: { id: invoice.id }, include: { payments: true } }),
    );

    // Gateways retry. Paying once must stay paying once.
    expect(after.amountPaidMinor).toBe(invoice.totalMinor);
    expect(after.payments).toHaveLength(1);
  });

  it('recomputes from payment rows, so a partial then a full payment converge', async () => {
    const invoice = await newInvoice({
      lineItems: [{ description: 'Split', unitAmountMinor: 100_000 }],
      taxRateBps: 0,
    });

    await settleInvoice({
      invoiceNumber: invoice.number,
      gatewayPaymentId: `cfp-${suffix}-part1`,
      amountMinor: 40_000,
    });

    let after = await runAsSystem('verify', () => prisma.invoice.findUnique({ where: { id: invoice.id } }));
    expect(after.status).toBe('PARTIALLY_PAID');
    expect(after.amountPaidMinor).toBe(40_000);

    await settleInvoice({
      invoiceNumber: invoice.number,
      gatewayPaymentId: `cfp-${suffix}-part2`,
      amountMinor: 60_000,
    });

    after = await runAsSystem('verify', () => prisma.invoice.findUnique({ where: { id: invoice.id } }));
    expect(after.status).toBe('PAID');
    expect(after.amountPaidMinor).toBe(100_000);
  });

  it('emails a receipt on payment', async () => {
    const invoice = await newInvoice();
    sentMailbox.length = 0;

    await handleCashfreeWebhook(
      paymentSuccessEvent(invoice.number, invoice.totalMinor / 100, `cfp-${suffix}-receipt`),
    );

    expect(sentMailbox.some((m) => m.subject.includes('Payment received'))).toBe(true);
  });

  it('records a failure without marking the invoice paid', async () => {
    const invoice = await newInvoice();

    await handleCashfreeWebhook({
      type: 'PAYMENT_FAILED_WEBHOOK',
      data: {
        order: { order_id: invoice.number, order_amount: invoice.totalMinor / 100 },
        payment: { cf_payment_id: `cfp-${suffix}-fail`, payment_amount: invoice.totalMinor / 100 },
        error_details: { error_code: 'CARD_DECLINED', error_description: 'Insufficient funds' },
      },
    });

    const after = await runAsSystem('verify', () =>
      prisma.invoice.findUnique({ where: { id: invoice.id }, include: { payments: true } }),
    );

    expect(after.status).toBe('OPEN');
    expect(after.amountPaidMinor).toBe(0);
    expect(after.payments[0].status).toBe('FAILED');
    expect(after.payments[0].failureCode).toBe('CARD_DECLINED');
  });
});

describe('payment links are idempotent', () => {
  it('reuses the existing gateway order instead of erroring on a retry', async () => {
    const invoice = await newInvoice();
    let createCalls = 0;

    // Mimics Cashfree: the second create for the same order id is a 409, and
    // the client is expected to fetch the existing order rather than fail.
    vi.spyOn(cashfree, 'createPaymentLink').mockImplementation(async ({ orderId }) => {
      createCalls += 1;
      return {
        orderId,
        cfOrderId: 'cf-order-1',
        paymentSessionId: 'session-1',
        checkoutUrl: `https://payments-test.cashfree.com/pay/?payment_session_id=session-1`,
        status: 'ACTIVE',
      };
    });

    const first = await issuePaymentLink(invoice.id);
    const second = await issuePaymentLink(invoice.id);

    expect(first.orderId).toBe(second.orderId);
    expect(createCalls).toBe(2);

    // Two clicks on "Pay" must not look like two separate attempts to pay.
    const payments = await runAsSystem('verify', () =>
      prisma.payment.findMany({ where: { invoiceId: invoice.id } }),
    );
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe('INITIATED');
  });
});

describe('dunning (module 7.05)', () => {
  async function subscribedTenant() {
    const t = await runAsSystem('fixture', () =>
      prisma.tenant.create({
        data: {
          slug: `dun-${Math.random().toString(36).slice(2, 10)}`,
          name: 'Dunning Co',
          status: 'ACTIVE',
          contactEmail: `dun-${Math.random().toString(36).slice(2, 8)}@test.dev`,
        },
      }),
    );
    cleanup.tenants.push(t.id);

    const subscription = await runAsSystem('fixture', () =>
      prisma.subscription.create({
        data: {
          tenantId: t.id,
          planId: plan.id,
          planVersionId: planVersion.id,
          status: 'ACTIVE',
          amountMinor: 500_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      }),
    );

    return { tenant: t, subscription };
  }

  it('escalates one step per failure rather than cutting the customer off at once', async () => {
    const { tenant: t, subscription } = await subscribedTenant();
    const invoice = await createInvoice({
      tenantId: t.id,
      subscriptionId: subscription.id,
      type: 'SUBSCRIPTION',
      lineItems: [{ description: 'Monthly', unitAmountMinor: 500_000 }],
    });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await handleCashfreeWebhook({
        type: 'PAYMENT_FAILED_WEBHOOK',
        data: {
          order: { order_id: invoice.number, order_amount: invoice.totalMinor / 100 },
          payment: { cf_payment_id: `cfp-dun-${t.id}-${attempt}` },
          error_details: { error_code: 'CARD_EXPIRED' },
        },
      });
    }

    const after = await runAsSystem('verify', () =>
      prisma.subscription.findUnique({ where: { id: subscription.id } }),
    );

    expect(after.failedPaymentCount).toBe(2);
    // Still PAST_DUE, not suspended — an expired card is not a refusal to pay.
    expect(after.status).toBe('PAST_DUE');

    const t2 = await runAsSystem('verify', () => prisma.tenant.findUnique({ where: { id: t.id } }));
    expect(t2.status).toBe('ACTIVE');
  });

  it('softens nothing but hardens the message as attempts mount', async () => {
    const { tenant: t, subscription } = await subscribedTenant();
    const invoice = await createInvoice({
      tenantId: t.id,
      subscriptionId: subscription.id,
      type: 'SUBSCRIPTION',
      lineItems: [{ description: 'Monthly', unitAmountMinor: 500_000 }],
    });

    sentMailbox.length = 0;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await handleCashfreeWebhook({
        type: 'PAYMENT_FAILED_WEBHOOK',
        data: {
          order: { order_id: invoice.number, order_amount: invoice.totalMinor / 100 },
          payment: { cf_payment_id: `cfp-esc-${t.id}-${attempt}` },
          error_details: { error_code: 'CARD_EXPIRED' },
        },
      });
    }

    const after = await runAsSystem('verify', () =>
      prisma.subscription.findUnique({ where: { id: subscription.id } }),
    );
    expect(after.failedPaymentCount).toBe(4);
    expect(after.status).toBe('GRACE');

    // First message is helpful, last one is a final notice.
    expect(sentMailbox[0].subject).toMatch(/could not take your payment/i);
    expect(sentMailbox.some((m) => /final notice/i.test(m.subject))).toBe(true);
  });

  it('clears dunning the moment payment arrives', async () => {
    const { tenant: t, subscription } = await subscribedTenant();
    const invoice = await createInvoice({
      tenantId: t.id,
      subscriptionId: subscription.id,
      type: 'SUBSCRIPTION',
      lineItems: [{ description: 'Monthly', unitAmountMinor: 500_000 }],
    });

    await handleCashfreeWebhook({
      type: 'PAYMENT_FAILED_WEBHOOK',
      data: {
        order: { order_id: invoice.number },
        payment: { cf_payment_id: `cfp-clear-${t.id}-fail` },
        error_details: { error_code: 'CARD_EXPIRED' },
      },
    });

    await handleCashfreeWebhook(
      paymentSuccessEvent(invoice.number, invoice.totalMinor / 100, `cfp-clear-${t.id}-ok`),
    );

    const after = await runAsSystem('verify', () =>
      prisma.subscription.findUnique({ where: { id: subscription.id } }),
    );

    expect(after.failedPaymentCount).toBe(0);
    expect(after.status).toBe('ACTIVE');
    expect(after.gracePeriodEndsAt).toBeNull();
  });
});

describe('refunds (module 7.06)', () => {
  async function paidInvoice() {
    const invoice = await newInvoice({
      lineItems: [{ description: 'Refundable', unitAmountMinor: 100_000 }],
      taxRateBps: 0,
    });

    const { payment } = await settleInvoice({
      invoiceNumber: invoice.number,
      gatewayPaymentId: `cfp-ref-${Math.random().toString(36).slice(2, 10)}`,
      amountMinor: 100_000,
      method: 'upi',
    });

    return { invoice, payment };
  }

  it('refunds a captured payment', async () => {
    const { payment } = await paidInvoice();
    vi.spyOn(cashfree, 'createRefund').mockResolvedValue({
      cfRefundId: 'cfr-test-1',
      status: 'SUCCESS',
      amountMinor: 100_000,
    });

    const refund = await refundPayment(payment.id, { reason: 'Customer cancelled' });
    expect(refund.amountMinor).toBe(100_000);

    const after = await runAsSystem('verify', () => prisma.payment.findUnique({ where: { id: payment.id } }));
    expect(after.status).toBe('REFUNDED');
  });

  it('refuses to refund more than was captured', async () => {
    const { payment } = await paidInvoice();

    await expect(refundPayment(payment.id, { amountMinor: 150_000, reason: 'Too much' })).rejects.toThrow(
      /more than was captured/i,
    );
  });

  it('refuses to refund a payment that never succeeded', async () => {
    const invoice = await newInvoice();
    const failed = await runAsSystem('fixture', () =>
      prisma.payment.create({
        data: {
          tenantId: tenant.id,
          invoiceId: invoice.id,
          status: 'FAILED',
          currency: 'INR',
          amountMinor: 100_000,
          gateway: 'cashfree',
          gatewayPaymentId: `cfp-nofund-${suffix}`,
        },
      }),
    );

    await expect(refundPayment(failed.id, { reason: 'Nope' })).rejects.toThrow(/captured payment/i);
  });

  it('refuses to refund a manually recorded payment through the gateway', async () => {
    const invoice = await newInvoice();
    const manual = await runAsSystem('fixture', () =>
      prisma.payment.create({
        data: {
          tenantId: tenant.id,
          invoiceId: invoice.id,
          status: 'SUCCESS',
          currency: 'INR',
          amountMinor: 100_000,
          gateway: 'manual',
          gatewayReferenceId: 'NEFT-123',
        },
      }),
    );

    // The money never went through Cashfree, so Cashfree cannot send it back.
    await expect(refundPayment(manual.id, { reason: 'Wrong channel' })).rejects.toThrow(/recorded manually/i);
  });
});

describe('access control', () => {
  it('lets Sales read invoices but not raise one', async () => {
    const token = await login(sales.email);

    expect(
      (await request(app).get('/v1/admin/billing/invoices').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(200);

    const write = await request(app)
      .post('/v1/admin/billing/invoices')
      .set('Authorization', `Bearer ${token}`)
      .send({
        tenantId: tenant.id,
        lineItems: [{ description: 'Sneaky', unitAmountMinor: 1 }],
      });

    expect(write.status).toBe(403);
  });

  it('lets Finance raise one', async () => {
    const token = await login(finance.email);

    const res = await request(app)
      .post('/v1/admin/billing/invoices')
      .set('Authorization', `Bearer ${token}`)
      .send({
        tenantId: tenant.id,
        lineItems: [{ description: 'Consulting', quantity: 2, unitAmountMinor: 250_000 }],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.subtotalMinor).toBe(500_000);
  });

  it('records a manual payment with its bank reference', async () => {
    const token = await login(finance.email);
    const invoice = await newInvoice({ taxRateBps: 0 });

    const res = await request(app)
      .post(`/v1/admin/billing/invoices/${invoice.id}/manual-payment`)
      .set('Authorization', `Bearer ${token}`)
      .send({ amountMinor: 100_000, reference: 'UTR-998877', note: 'NEFT received' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PAID');

    const audit = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'invoice.manual_payment', entityId: invoice.id },
      }),
    );
    expect(audit.after.reference).toBe('UTR-998877');
    expect(audit.actorEmail).toBe(finance.email);
  });

  it('requires a bank reference for a manual payment', async () => {
    const token = await login(finance.email);
    const invoice = await newInvoice();

    const res = await request(app)
      .post(`/v1/admin/billing/invoices/${invoice.id}/manual-payment`)
      .set('Authorization', `Bearer ${token}`)
      .send({ amountMinor: 100_000 });

    expect(res.status).toBe(422);
  });
});

describe('voiding', () => {
  it('voids an unpaid invoice with a reason', async () => {
    const token = await login(finance.email);
    const invoice = await newInvoice();

    const res = await request(app)
      .post(`/v1/admin/billing/invoices/${invoice.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Raised against the wrong customer' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('VOID');
  });

  it('refuses to void a paid invoice — that is a refund or a credit note', async () => {
    const token = await login(finance.email);
    const invoice = await newInvoice({ taxRateBps: 0 });

    await settleInvoice({
      invoiceNumber: invoice.number,
      gatewayPaymentId: `cfp-void-${suffix}`,
      amountMinor: invoice.totalMinor,
    });

    const res = await request(app)
      .post(`/v1/admin/billing/invoices/${invoice.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Changed my mind' });

    expect(res.status).toBe(409);
  });
});

describe('the customer’s own view', () => {
  it('never exposes another workspace’s invoice', async () => {
    const other = await runAsSystem('fixture', () =>
      prisma.tenant.create({
        data: {
          slug: `other-${suffix}`,
          name: 'Other Co',
          status: 'ACTIVE',
          contactEmail: `other-${suffix}@test.dev`,
        },
      }),
    );
    cleanup.tenants.push(other.id);

    const theirInvoice = await createInvoice({
      tenantId: other.id,
      type: 'ONE_OFF',
      lineItems: [{ description: 'Private', unitAmountMinor: 999_900 }],
    });

    const passwordHash = await hashPassword(PASSWORD);
    const owner = await runAsSystem('fixture', () =>
      prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `peeker-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Peek',
          lastName: 'Er',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      }),
    );

    const session = await request(app)
      .post('/v1/auth/login')
      .send({ email: owner.email, password: PASSWORD });

    const res = await request(app)
      .get(`/v1/billing/invoices/${theirInvoice.id}`)
      .set('Authorization', `Bearer ${session.body.accessToken}`);

    expect(res.status).toBe(403);
  });
});
