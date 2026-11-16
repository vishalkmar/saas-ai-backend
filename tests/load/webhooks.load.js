import { createHmac } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { createInvoice } from '../../src/services/invoice.service.js';
import { call, listen, runLoad } from './harness.js';

/**
 * Load: payment webhooks (32.02).
 *
 * Gateways deliver at least once, and under their own load they deliver the
 * same event several times **at once** — from parallel workers, after a slow
 * acknowledgement. The sequential duplicate is tested in billing.test.js; this
 * is the concurrent one. Every copy must be acknowledged, and the money, the
 * receipt and the audit record must each happen exactly once.
 */

const SECRET = 'test-webhook-secret'; // tests/setup.js
const INVOICES = 40;
const COPIES = 4; // each event delivered this many times concurrently
const suffix = String(Date.now()).slice(-9);

let server;
let tenant;
const invoices = [];

function signed(body) {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', SECRET)
    .update(timestamp + raw)
    .digest('base64');
  return { raw, headers: { 'x-webhook-signature': signature, 'x-webhook-timestamp': timestamp } };
}

beforeAll(async () => {
  server = await listen(createApp());
  tenant = await runAsSystem('webhook load tenant', () =>
    prisma.tenant.create({
      data: {
        slug: `load-wh-${suffix}`,
        name: 'Webhook Load Co',
        status: 'ACTIVE',
        contactEmail: `load-wh-${suffix}@test.dev`,
      },
    }),
  );
  for (let i = 0; i < INVOICES; i += 1) {
    invoices.push(
      await createInvoice({
        tenantId: tenant.id,
        type: 'ONE_OFF',
        lineItems: [{ description: `Load ${i}`, unitAmountMinor: 100_000 + i }],
      }),
    );
  }
});

afterAll(async () => {
  await server?.close();
  await runAsSystem('webhook load teardown', async () => {
    await prisma.auditLog.deleteMany({ where: { tenantId: tenant.id } });
    await prisma.tenant.delete({ where: { id: tenant.id } });
  });
});

describe('payment webhooks under concurrent redelivery', () => {
  it('acknowledges every copy and settles each payment exactly once', async () => {
    sentMailbox.length = 0;

    const tasks = invoices.flatMap((invoice) => {
      const event = {
        type: 'PAYMENT_SUCCESS_WEBHOOK',
        data: {
          order: { order_id: invoice.number, order_amount: invoice.totalMinor / 100 },
          payment: {
            cf_payment_id: `load-${suffix}-${invoice.number}`,
            payment_amount: invoice.totalMinor / 100,
            payment_status: 'SUCCESS',
            payment_group: 'upi',
          },
        },
      };
      // The copies sit next to each other in the queue, so they are in flight
      // together — which is the case that matters.
      return Array.from({ length: COPIES }, () => () => {
        const { raw, headers } = signed(event);
        return call(`${server.url}/v1/billing/webhook/cashfree`, { method: 'POST', raw, headers });
      });
    });

    const summary = await runLoad({ name: 'cashfree webhooks', concurrency: 40, tasks });

    // Every delivery acknowledged: a non-2xx makes the gateway retry again.
    expect(summary.statuses).toEqual({ 200: INVOICES * COPIES });
    // Copies of one event queue on the invoice's row lock by design, so the
    // last of four waits for the other three. Cashfree allows a webhook ~30 s
    // before retrying; this is the budget that matters, with a wide margin.
    expect(summary.p95).toBeLessThan(3000);

    const rows = await runAsSystem('read settled invoices', () =>
      prisma.invoice.findMany({
        where: { id: { in: invoices.map((invoice) => invoice.id) } },
        include: { payments: true },
      }),
    );
    for (const invoice of rows) {
      expect(invoice.status).toBe('PAID');
      expect(invoice.amountPaidMinor).toBe(invoice.totalMinor);
      expect(invoice.payments).toHaveLength(1);
    }

    const audits = await runAsSystem('read payment audits', () =>
      prisma.auditLog.groupBy({
        by: ['entityId'],
        where: { tenantId: tenant.id, action: 'invoice.payment_received' },
        _count: true,
      }),
    );
    expect(audits).toHaveLength(INVOICES);
    expect(audits.every((row) => row._count === 1)).toBe(true);

    // One receipt per payment, not one per delivery.
    const receipts = sentMailbox.filter((mail) => /receipt|payment/i.test(mail.subject ?? ''));
    const perInvoice = new Map();
    for (const mail of receipts) {
      const number = invoices.find((invoice) => JSON.stringify(mail).includes(invoice.number))?.number;
      if (number) perInvoice.set(number, (perInvoice.get(number) ?? 0) + 1);
    }
    expect(perInvoice.size).toBe(INVOICES);
    expect([...perInvoice.values()].filter((count) => count > 1)).toEqual([]);
  });
});
