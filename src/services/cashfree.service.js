import { createHmac, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env.js';
import { UnauthorizedError, UpstreamError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('cashfree');

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The Cashfree gateway client (Phase 5 plan sync, Phase 7 money movement).
 *
 * ## Two rules this module exists to enforce
 *
 * **1. No card data ever touches this platform** (module 7.08). Every payment
 * goes through a Cashfree-hosted checkout: we create an order, hand the
 * customer a link, and learn the outcome from a signed webhook. There is no
 * endpoint here that accepts a card number, and there never should be — PCI
 * scope is something you avoid, not something you manage.
 *
 * **2. Our database is the source of truth for what is owed.** Cashfree holds a
 * copy so it can collect. When the two disagree, the nightly reconciliation
 * (module 7.09) believes the gateway about what was *paid* and believes us
 * about what was *owed*.
 *
 * ## Amounts
 *
 * Cashfree speaks major units (rupees); we store minor (paise). Every
 * conversion happens in this file and nowhere else — getting it backwards is a
 * hundred-fold billing error, so it gets exactly one place to go wrong.
 */

const toMajor = (minor) => Number((minor / 100).toFixed(2));
export const toMinor = (major) => Math.round(Number(major) * 100);

export function isCashfreeConfigured() {
  return Boolean(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);
}

/**
 * @param {string} path
 * @param {{method?: string, body?: unknown}} [options]
 */
async function cashfreeRequest(path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${env.CASHFREE_API_URL}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        'x-client-id': env.CASHFREE_APP_ID,
        'x-client-secret': env.CASHFREE_SECRET_KEY,
        'x-api-version': env.CASHFREE_API_VERSION,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const payload = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, payload };
  } catch (error) {
    if (error.name === 'AbortError') {
      log.error({ path }, 'Cashfree request timed out');
    } else {
      log.error({ err: error, path }, 'Cashfree request failed');
    }
    throw new UpstreamError('Cashfree', error);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Cashfree plan ids must be stable and unique per plan *version*.
 *
 * Versioned on purpose: Cashfree plans are immutable once a subscription
 * references them, so re-pricing has to produce a new plan on their side too —
 * exactly mirroring our own versioning rule.
 */
export const cashfreePlanId = (planKey, version, cycle) =>
  `${planKey}_v${version}_${cycle}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');

/** Alphanumerics, spaces and hyphens only — everything else Cashfree rejects. */
const sanitisePlanName = (name) =>
  name
    .replace(/[^a-zA-Z0-9 -]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);

/**
 * Mirror a plan's current version into Cashfree, as one plan per billing cycle.
 *
 * Monthly and yearly are separate Cashfree plans because their interval differs
 * and Cashfree has no concept of one plan with two cadences.
 *
 * @param {{id: string, key: string, name: string, currency: string, isEnterprise?: boolean, versions: Array<object>}} plan
 */
export async function syncPlanToCashfree(plan) {
  if (!isCashfreeConfigured()) {
    log.debug({ planId: plan.id }, 'Cashfree not configured — skipping plan sync');
    return { synced: false, reason: 'not_configured' };
  }

  const version = plan.versions?.find((v) => v.isCurrent) ?? plan.versions?.[0];
  if (!version) return { synced: false, reason: 'no_version' };

  // Enterprise pricing is negotiated per contract, so there is no list price to
  // mirror. Those subscriptions are created with an explicit amount in Phase 7.
  if (plan.isEnterprise) {
    return { synced: false, reason: 'enterprise_custom_pricing' };
  }

  // Cashfree requires the interval type uppercase: DAY | WEEK | MONTH | YEAR.
  // Lowercase is rejected with a 400, which is only visible against the real
  // sandbox — worth pinning down rather than inferring from the docs.
  const cycles = [
    { cycle: 'monthly', amountMinor: version.monthlyPriceMinor, intervalType: 'MONTH' },
    { cycle: 'yearly', amountMinor: version.yearlyPriceMinor, intervalType: 'YEAR' },
  ].filter((c) => c.amountMinor > 0);

  const results = [];

  for (const { cycle, amountMinor, intervalType } of cycles) {
    const planId = cashfreePlanId(plan.key, version.version, cycle);

    const existing = await cashfreeRequest(`/plans/${planId}`);
    if (existing.ok) {
      // Already mirrored. Cashfree plans are immutable once referenced, which
      // is why the id carries the version — nothing to update here.
      results.push({ planId, cycle, status: 'already_exists' });
      continue;
    }

    const created = await cashfreeRequest('/plans', {
      method: 'POST',
      body: {
        plan_id: planId,
        // Cashfree only accepts alphanumerics and a few punctuation marks in a
        // plan name — parentheses are rejected — so our own name is sanitised
        // rather than passed through. This is a display label on their side;
        // the id is what actually links the two systems.
        plan_name: sanitisePlanName(`${plan.name} ${cycle}`),
        plan_type: 'PERIODIC',
        plan_currency: plan.currency,
        // Cashfree takes major units; ours are minor. Getting this backwards
        // would overcharge by 100×, so the conversion lives in exactly one place.
        plan_recurring_amount: amountMinor / 100,
        plan_max_amount: amountMinor / 100,
        plan_interval_type: intervalType,
        plan_intervals: 1,
        plan_note: `Synced from platform plan ${plan.key} v${version.version}`,
      },
    });

    if (created.ok) {
      results.push({ planId, cycle, status: 'created' });
      log.info({ planId, cycle, planKey: plan.key }, 'Plan mirrored to Cashfree');
    } else {
      results.push({
        planId,
        cycle,
        status: 'failed',
        code: created.payload?.code ?? created.status,
        message: created.payload?.message,
      });
      log.warn(
        { planId, status: created.status, message: created.payload?.message },
        'Cashfree rejected the plan',
      );
    }
  }

  return { synced: results.some((r) => r.status !== 'failed'), results };
}

// =============================================================================
//  Orders and hosted checkout (modules 7.01, 7.08)
// =============================================================================

/**
 * Create an order and get back a hosted-checkout link.
 *
 * Used for the one-time setup fee, for any manual charge, and as the fallback
 * when a recurring charge needs the customer to re-authorise.
 *
 * @param {object} params
 * @param {string} params.orderId       our invoice number — the idempotency key
 * @param {number} params.amountMinor
 * @param {string} params.currency
 * @param {{id: string, email: string, phone?: string, name?: string}} params.customer
 * @param {string} [params.note]
 * @param {string} [params.returnUrl]
 */
export async function createPaymentLink({ orderId, amountMinor, currency, customer, note, returnUrl }) {
  requireConfigured();

  const response = await cashfreeRequest('/orders', {
    method: 'POST',
    body: {
      // Passing our own invoice number makes the call idempotent: retrying
      // after a timeout returns the existing order rather than charging twice.
      order_id: orderId,
      order_amount: toMajor(amountMinor),
      order_currency: currency,
      customer_details: {
        customer_id: customer.id,
        customer_email: customer.email,
        // Cashfree rejects an order with no phone. A placeholder is honest
        // here — the customer pays by whatever method they choose on the
        // hosted page, and the phone is never used to contact them.
        customer_phone: customer.phone || '9999999999',
        ...(customer.name ? { customer_name: customer.name.slice(0, 100) } : {}),
      },
      order_note: note?.slice(0, 200),
      order_meta: {
        return_url: returnUrl ?? `${env.APP_PUBLIC_URL}/app/invoices?order={order_id}`,
        // Webhooks are configured per-account in the Cashfree dashboard rather
        // than per-order, so that our single verified endpoint handles them all.
      },
    },
  });

  if (!response.ok) {
    /**
     * A 409 means this order id already exists — which is the *expected* result
     * of a retry, not a failure. Passing our invoice number as the order id is
     * what makes the call idempotent, so the right response is to hand back the
     * order that already exists rather than an error.
     *
     * Without this, a customer clicking "Pay" twice, or any network retry, gets
     * a 502 instead of a checkout page.
     */
    if (response.status === 409) {
      const existing = await getOrder(orderId);
      // Reused only while it can still be paid, for the same amount (48.18):
      // an expired order, or one for a different amount, shows the customer a
      // dead or wrong checkout. Then a fresh order is opened as `<number>_R<n>`.
      if (existing?.payment_session_id && existing.order_status === 'ACTIVE' && toMinor(existing.order_amount) === amountMinor) {
        log.info({ orderId }, 'Reusing the existing Cashfree order');
        return presentOrder(existing);
      }
      const base = invoiceNumberOfOrder(orderId);
      const attempt = Number(/_R(\d+)$/.exec(orderId)?.[1] ?? 0) + 1;
      if (attempt <= MAX_ORDER_ATTEMPTS) {
        log.info({ orderId, status: existing?.order_status }, 'The Cashfree order can no longer be paid; opening a new one');
        return createPaymentLink({ orderId: `${base}_R${attempt}`, amountMinor, currency, customer, note, returnUrl });
      }
    }

    log.error(
      { orderId, status: response.status, message: response.payload?.message },
      'Cashfree rejected an order',
    );
    throw new UpstreamError('Cashfree');
  }

  return presentOrder(response.payload);
}

const MAX_ORDER_ATTEMPTS = 20;

/** The invoice an order pays: its id, without a `_R<n>` retry suffix. */
export function invoiceNumberOfOrder(orderId) {
  return String(orderId ?? '').replace(/_R\d+$/, '');
}

function presentOrder(order) {
  return {
    orderId: order.order_id,
    cfOrderId: order.cf_order_id,
    paymentSessionId: order.payment_session_id,
    // Cashfree's checkout opens only through its JS SDK with the session id
    // (a plain URL is a 404: found in the 48.18 sandbox run). The /pay
    // page (served by the API, pay.routes.js) loads the SDK and hands over.
    checkoutUrl: `${env.API_PUBLIC_URL}/pay?${new URLSearchParams({ session: order.payment_session_id, mode: checkoutMode() })}`,
    status: order.order_status,
    expiresAt: order.order_expiry_time,
  };
}

/** Read an order back — used by reconciliation and by the return-URL handler. */
export async function getOrder(orderId) {
  requireConfigured();
  const response = await cashfreeRequest(`/orders/${encodeURIComponent(orderId)}`);
  return response.ok ? response.payload : null;
}

/** Every payment attempt against one order, successful or not. */
export async function getOrderPayments(orderId) {
  requireConfigured();
  const response = await cashfreeRequest(`/orders/${encodeURIComponent(orderId)}/payments`);
  return response.ok && Array.isArray(response.payload) ? response.payload : [];
}

// =============================================================================
//  Refunds (module 7.06)
// =============================================================================

/**
 * @param {object} params
 * @param {string} params.orderId
 * @param {string} params.refundId  our own refund row id — idempotency key
 * @param {number} params.amountMinor
 * @param {string} [params.reason]
 */
export async function createRefund({ orderId, refundId, amountMinor, reason }) {
  requireConfigured();

  const response = await cashfreeRequest(`/orders/${encodeURIComponent(orderId)}/refunds`, {
    method: 'POST',
    body: {
      refund_id: refundId,
      refund_amount: toMajor(amountMinor),
      refund_note: reason?.slice(0, 200) ?? 'Refund issued by the platform',
      refund_speed: 'STANDARD',
    },
  });

  if (!response.ok) {
    log.error(
      { orderId, refundId, status: response.status, message: response.payload?.message },
      'Cashfree rejected a refund',
    );
    throw new UpstreamError('Cashfree');
  }

  return {
    cfRefundId: response.payload.cf_refund_id,
    status: response.payload.refund_status,
    amountMinor: toMinor(response.payload.refund_amount),
  };
}

// =============================================================================
//  Webhooks (module 7.03)
// =============================================================================

/**
 * Verify a webhook signature.
 *
 * Cashfree signs `timestamp + rawBody` with the account's webhook secret and
 * sends base64 HMAC-SHA256. Two details that matter:
 *
 * - The **raw bytes** must be signed, not a re-serialised object. Express keeps
 *   them on `req.rawBody` (see app.js) precisely for this.
 * - The timestamp is checked against a tolerance window, so a signature
 *   captured off the wire cannot be replayed indefinitely.
 *
 * An unsigned endpoint here would let anyone mark any invoice paid, which is
 * why a missing secret is a hard failure rather than a skipped check.
 *
 * @param {Buffer|string} rawBody
 * @param {string} signature   the `x-webhook-signature` header
 * @param {string} timestamp   the `x-webhook-timestamp` header
 * @param {number} [toleranceSeconds]
 */
export function verifyWebhookSignature(rawBody, signature, timestamp, toleranceSeconds = 300) {
  if (!env.CASHFREE_WEBHOOK_SECRET) {
    // Refusing is the only safe behaviour: accepting unverified payment events
    // would let anyone with the URL settle invoices they have not paid.
    throw new UnauthorizedError('Webhook verification is not configured.');
  }

  if (!signature || !timestamp) {
    throw new UnauthorizedError('Webhook signature missing.');
  }

  // Cashfree sends epoch **milliseconds**; read as seconds, every real webhook
  // looked 50,000 years old and was refused. Either unit is accepted (the
  // signature still covers the exact string), and the window is unchanged.
  const stamp = Number(timestamp);
  const age = Math.abs(Date.now() / 1000 - (stamp > 1e12 ? stamp / 1000 : stamp));
  if (!Number.isFinite(age) || age > toleranceSeconds) {
    log.warn({ timestamp, age }, 'Rejected a webhook outside the replay window');
    throw new UnauthorizedError('Webhook timestamp is outside the accepted window.');
  }

  const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = createHmac('sha256', env.CASHFREE_WEBHOOK_SECRET)
    .update(timestamp + payload)
    .digest('base64');

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    log.error('Webhook signature did not verify');
    throw new UnauthorizedError('Webhook signature is invalid.');
  }

  return true;
}

// =============================================================================

function requireConfigured() {
  if (!isCashfreeConfigured()) {
    throw new UpstreamError('Cashfree', new Error('Cashfree credentials are not configured'));
  }
}

/**
 * Sandbox and production are different hosts (module 7.07). Derived from
 * `CASHFREE_ENV` rather than configured separately, so the two can never be
 * mismatched — test keys pointing at the live checkout is the kind of mistake
 * that is only noticed by a customer.
 */
function checkoutMode() {
  return env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox';
}

/** Connectivity probe, surfaced on the Admin plans screen. */
export async function checkCashfreeConnection() {
  if (!isCashfreeConfigured()) return { configured: false, reachable: false };

  try {
    // Fetching a plan id that will not exist is the cheapest authenticated call
    // available: a 404 proves the credentials were accepted, a 401 proves they
    // were not.
    const probe = await cashfreeRequest('/plans/__connectivity_probe__');
    return {
      configured: true,
      reachable: probe.status !== 401 && probe.status !== 403,
      environment: env.CASHFREE_ENV,
      status: probe.status,
    };
  } catch {
    return { configured: true, reachable: false, environment: env.CASHFREE_ENV };
  }
}
