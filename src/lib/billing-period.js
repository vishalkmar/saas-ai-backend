/**
 * Billing period arithmetic.
 *
 * Pure functions, no database, no clock of their own — every entry point takes
 * the dates it needs. Billing bugs are expensive and hard to spot after the
 * fact, so the arithmetic lives in one file that can be tested exhaustively
 * rather than being spread across the services that need it.
 *
 * Two rules hold throughout:
 *
 * 1. **Money is integer minor units.** Never a float, never a division that is
 *    not immediately rounded.
 * 2. **Time is whole days.** Not because seconds would be harder, but because a
 *    customer can check "you used 18 of 30 days" and cannot check a figure
 *    derived from milliseconds. An invoice line has to be defensible.
 */

const DAY_MS = 86_400_000;

/**
 * Add months, clamping to the end of the target month.
 *
 * `setMonth` alone is wrong at month ends: January 31 plus one month gives
 * **March 3**, because there is no February 31 and JavaScript rolls over. A
 * customer billed on the 31st would silently drift to the 3rd and then stay
 * there — their billing date would wander forwards every year.
 *
 * Clamping instead gives Jan 31 → Feb 28 (or 29) → Mar 31: the anchor day is
 * preserved whenever the month is long enough to hold it.
 *
 * @param {Date} date
 * @param {number} months
 * @returns {Date}
 */
export function addMonths(date, months) {
  const source = new Date(date);
  const targetMonth = source.getUTCMonth() + months;

  const result = new Date(
    Date.UTC(
      source.getUTCFullYear(),
      targetMonth,
      1,
      source.getUTCHours(),
      source.getUTCMinutes(),
      source.getUTCSeconds(),
      source.getUTCMilliseconds(),
    ),
  );

  const lastDay = daysInMonth(result.getUTCFullYear(), result.getUTCMonth());
  result.setUTCDate(Math.min(source.getUTCDate(), lastDay));

  return result;
}

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * The end of a billing period that starts at `start`.
 *
 * @param {Date} start
 * @param {'MONTHLY'|'YEARLY'} cycle
 */
export function periodEndFor(start, cycle) {
  return addMonths(start, cycle === 'YEARLY' ? 12 : 1);
}

/**
 * Whole days between two instants, rounded to the nearest day.
 *
 * Rounding rather than flooring matters because of DST: a period spanning a
 * clock change is 29 days and 23 hours, which floors to 29 and would quietly
 * shorten one period a year. Rounding gives the 30 a human would count.
 *
 * @returns {number} never negative
 */
export function daysBetween(from, to) {
  return Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / DAY_MS));
}

/**
 * The unused value of a period, in minor units.
 *
 * This is the whole of proration. Everything else is deciding *when* to apply
 * it and *which* amounts to compare.
 *
 * @param {object} params
 * @param {number} params.amountMinor  what the full period costs
 * @param {Date} params.periodStart
 * @param {Date} params.periodEnd
 * @param {Date} params.at             the moment of the change
 * @returns {{amountMinor: number, daysTotal: number, daysRemaining: number, daysUsed: number}}
 */
export function unusedValue({ amountMinor, periodStart, periodEnd, at }) {
  const daysTotal = daysBetween(periodStart, periodEnd);

  // A zero-length period would divide by zero. It should not happen, but a
  // billing function that throws mid-cycle is worse than one that returns zero.
  if (daysTotal <= 0) {
    return { amountMinor: 0, daysTotal: 0, daysRemaining: 0, daysUsed: 0 };
  }

  const daysRemaining = Math.min(daysTotal, daysBetween(at, periodEnd));

  return {
    amountMinor: Math.round((amountMinor * daysRemaining) / daysTotal),
    daysTotal,
    daysRemaining,
    daysUsed: daysTotal - daysRemaining,
  };
}

/**
 * What a mid-cycle plan change is worth.
 *
 * Credit the unused part of what they are on, charge the unused part of what
 * they are moving to, and the difference is what changes hands. Both sides use
 * the *same* day count, so the arithmetic cannot favour one direction.
 *
 * The caller decides what to do with the result — see `subscription.service.js`
 * for the policy, which is deliberately not the same in both directions.
 *
 * @param {object} params
 * @param {number} params.currentAmountMinor
 * @param {number} params.nextAmountMinor
 * @param {Date} params.periodStart
 * @param {Date} params.periodEnd
 * @param {Date} params.at
 */
export function prorateChange({ currentAmountMinor, nextAmountMinor, periodStart, periodEnd, at }) {
  const credit = unusedValue({
    amountMinor: currentAmountMinor,
    periodStart,
    periodEnd,
    at,
  });
  const charge = unusedValue({ amountMinor: nextAmountMinor, periodStart, periodEnd, at });

  return {
    creditMinor: credit.amountMinor,
    chargeMinor: charge.amountMinor,
    netMinor: charge.amountMinor - credit.amountMinor,
    daysTotal: credit.daysTotal,
    daysRemaining: credit.daysRemaining,
    daysUsed: credit.daysUsed,
    direction: nextAmountMinor > currentAmountMinor ? 'upgrade' : 'downgrade',
  };
}

/**
 * Overage on one metered quantity.
 *
 * Priced per block (per 1,000 messages, per call minute), and the **block is
 * rounded up**: 1,001 messages over a 1,000-message quota bills one full block.
 * Billing a fraction of a block would be more precise and would produce an
 * invoice line the customer cannot reproduce.
 *
 * @param {object} params
 * @param {number} params.used
 * @param {number} params.included         quota; 0 means nothing is included
 * @param {number} params.blockSize        1 for per-unit pricing
 * @param {number} params.pricePerBlockMinor
 */
export function overageFor({ used, included, blockSize, pricePerBlockMinor }) {
  const excess = Math.max(0, used - included);

  if (excess === 0 || pricePerBlockMinor <= 0 || blockSize <= 0) {
    return { excess, blocks: 0, amountMinor: 0 };
  }

  const blocks = Math.ceil(excess / blockSize);
  return { excess, blocks, amountMinor: blocks * pricePerBlockMinor };
}

/** @param {Date} date @param {number} days */
export function addDays(date, days) {
  return new Date(new Date(date).getTime() + days * DAY_MS);
}

export { DAY_MS };
