import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Phase 48.18 — found in the Cashfree sandbox run: a plain checkout URL is a
 * 404 (checkout opens through the SDK, via our /pay page), and an order id
 * already used by an expired order, or one for another amount, must not be
 * handed to the customer again.
 */
process.env.CASHFREE_APP_ID = 'test-app';
process.env.CASHFREE_SECRET_KEY = 'test-secret';
process.env.CASHFREE_ENV = 'sandbox';
process.env.API_PUBLIC_URL = 'https://api.example.test';

const orders = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = vi.fn(async (url, options = {}) => {
  const path = new URL(url).pathname.replace(/^.*\/orders/, '/orders');
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  if (options.method === 'POST' && path === '/orders') {
    const body = JSON.parse(options.body);
    if (orders.has(body.order_id)) return json(409, { message: 'order already exists' });
    const order = { order_id: body.order_id, cf_order_id: 1, payment_session_id: `session_${body.order_id.replace(/[^A-Za-z0-9]/g, '')}abcdefghij`, order_status: 'ACTIVE', order_amount: body.order_amount };
    orders.set(body.order_id, order);
    return json(200, order);
  }
  const id = decodeURIComponent(path.split('/')[2] ?? '');
  return orders.has(id) ? json(200, orders.get(id)) : json(404, { message: 'not found' });
});

const { createPaymentLink, invoiceNumberOfOrder } = await import('../../src/services/cashfree.service.js');
const customer = { id: 't1', email: 'a@example.test', name: 'A' };

afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => orders.clear());

describe('Cashfree orders', () => {
  it('links to the /pay hand-over page, never a bare Cashfree URL', async () => {
    const link = await createPaymentLink({ orderId: 'INV-1', amountMinor: 1_769_882, currency: 'INR', customer });
    expect(link.checkoutUrl).toMatch(/^https:\/\/api\.example\.test\/pay\?session=session_.+&mode=sandbox$/);
  });

  it('reuses a payable order for the same amount (a double click), and opens a new one otherwise', async () => {
    const first = await createPaymentLink({ orderId: 'INV-2', amountMinor: 50_000, currency: 'INR', customer });
    const again = await createPaymentLink({ orderId: 'INV-2', amountMinor: 50_000, currency: 'INR', customer });
    expect(again.orderId).toBe(first.orderId);

    orders.get('INV-2').order_status = 'EXPIRED';
    const reopened = await createPaymentLink({ orderId: 'INV-2', amountMinor: 50_000, currency: 'INR', customer });
    expect(reopened.orderId).toBe('INV-2_R1');

    const otherAmount = await createPaymentLink({ orderId: 'INV-2', amountMinor: 60_000, currency: 'INR', customer });
    expect(otherAmount.orderId).toBe('INV-2_R2');
    expect(invoiceNumberOfOrder('INV-2_R2')).toBe('INV-2');
    expect(invoiceNumberOfOrder('INV-2026-0002')).toBe('INV-2026-0002');
  });
});
