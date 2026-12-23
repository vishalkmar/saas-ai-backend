import { prisma } from '../lib/prisma.js';
import { onSubscriptionWrite } from '../lib/subscription-events.js';
import { runAsSystem } from '../lib/tenant-scope.js';

/**
 * The usage month (Phase 48.1).
 *
 * Every monthly allowance — messages, call minutes, reports, API calls — is
 * counted over the same window, so the meter, the warning and the invoice can
 * never disagree about which usage counts:
 *
 * - With a subscription: monthly windows anchored on the day the subscription's
 *   current period started. For a monthly plan that is exactly the billing
 *   period. For a yearly plan it is each month of the year, so "25,000 messages
 *   a month" stays a monthly allowance instead of silently becoming yearly.
 * - Without one: the calendar month in UTC.
 *
 * An anchor on the 31st falls on the last day of shorter months and returns to
 * the 31st afterwards: each window is computed from the anchor, never from the
 * previous window, so it cannot drift.
 */

const ACTIVE = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'];
const CACHE_MS = 60_000;

/** @type {Map<string, { anchor: Date|null, until: number }>} */
const anchors = new Map();

// Any subscription write may move an anchor; writes are rare, so forget all.
onSubscriptionWrite(() => anchors.clear());

/**
 * @param {Date|null|undefined} anchor  the subscription's current period start
 * @param {Date} at
 * @returns {{ start: Date, end: Date }}
 */
export function usagePeriodFor(anchor, at = new Date()) {
  if (!anchor) {
    return {
      start: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)),
      end: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)),
    };
  }

  let months = (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + (at.getUTCMonth() - anchor.getUTCMonth());
  // At most one step off either way, from the day of the month and the time.
  while (monthFrom(anchor, months) > at) months -= 1;
  while (monthFrom(anchor, months + 1) <= at) months += 1;

  return { start: monthFrom(anchor, months), end: monthFrom(anchor, months + 1) };
}

/** `anchor` moved by whole months, clamped to the end of a shorter month. */
function monthFrom(anchor, months) {
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(anchor.getUTCDate(), lastDay),
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/**
 * The usage month a tenant is in at `at`.
 *
 * Cached for a minute per tenant: this runs for every metered event, and a
 * subscription's anchor only changes when its plan does.
 *
 * @param {string} tenantId
 * @param {Date} [at]
 */
export async function currentUsagePeriod(tenantId, at = new Date()) {
  return usagePeriodFor(await anchorFor(tenantId), at);
}

async function anchorFor(tenantId) {
  const cached = anchors.get(tenantId);
  if (cached && cached.until > Date.now()) return cached.anchor;

  const subscription = await runAsSystem('read the usage month anchor', () =>
    prisma.subscription.findFirst({
      where: { tenantId, status: { in: ACTIVE } },
      orderBy: { createdAt: 'desc' },
      select: { currentPeriodStart: true },
    }),
  );
  const anchor = subscription?.currentPeriodStart ?? null;

  if (anchors.size > 10_000) anchors.clear();
  anchors.set(tenantId, { anchor, until: Date.now() + CACHE_MS });
  return anchor;
}

/** Drop the cached anchor after a plan change, or every anchor in tests. */
export function forgetUsagePeriod(tenantId) {
  if (tenantId) anchors.delete(tenantId);
  else anchors.clear();
}
