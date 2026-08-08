import { describe, expect, it } from 'vitest';

import {
  addDays,
  addMonths,
  daysBetween,
  overageFor,
  periodEndFor,
  prorateChange,
  unusedValue,
} from '../../src/lib/billing-period.js';

/**
 * Phase 8, module 8.09 — the arithmetic under the subscription lifecycle.
 *
 * These are the tests that matter most in the whole phase. Everything else can
 * be caught by a customer complaining; a rounding error in here is silent, is
 * wrong on every invoice, and is only found months later by an accountant.
 */

const utc = (y, m, d, h = 0) => new Date(Date.UTC(y, m - 1, d, h));

describe('addMonths: month-end anchors', () => {
  /**
   * The bug this exists for: `date.setMonth(m + 1)` on 31 January gives **3
   * March**, because there is no 31 February and JavaScript rolls over. A
   * customer billed on the 31st would silently move to the 3rd and stay there.
   */
  it('clamps to the last day of a shorter month instead of rolling over', () => {
    expect(addMonths(utc(2026, 1, 31), 1)).toEqual(utc(2026, 2, 28));
    expect(addMonths(utc(2026, 3, 31), 1)).toEqual(utc(2026, 4, 30));
    expect(addMonths(utc(2026, 5, 31), 1)).toEqual(utc(2026, 6, 30));
  });

  it('handles the leap year', () => {
    expect(addMonths(utc(2028, 1, 31), 1)).toEqual(utc(2028, 2, 29));
    expect(addMonths(utc(2028, 2, 29), 12)).toEqual(utc(2029, 2, 28));
  });

  it('restores the anchor day once the month is long enough again', () => {
    // Jan 31 → Feb 28 → Mar 31, not Feb 28 → Mar 28. The anchor is the source
    // date, so the billing day does not drift forward permanently.
    const anchor = utc(2026, 1, 31);
    expect(addMonths(anchor, 1)).toEqual(utc(2026, 2, 28));
    expect(addMonths(anchor, 2)).toEqual(utc(2026, 3, 31));
  });

  it('rolls the year over', () => {
    expect(addMonths(utc(2026, 12, 15), 1)).toEqual(utc(2027, 1, 15));
    expect(addMonths(utc(2026, 6, 15), 12)).toEqual(utc(2027, 6, 15));
  });

  it('preserves the time of day', () => {
    expect(addMonths(utc(2026, 3, 15, 14), 1).getUTCHours()).toBe(14);
  });

  it('never drifts across twelve consecutive months', () => {
    let date = utc(2026, 1, 31);
    const days = [];
    for (let i = 0; i < 12; i += 1) {
      date = addMonths(utc(2026, 1, 31), i);
      days.push(date.getUTCDate());
    }
    // Every month that can hold the 31st does.
    expect(days).toEqual([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
  });
});

describe('periodEndFor', () => {
  it('adds one month for a monthly cycle and twelve for a yearly one', () => {
    expect(periodEndFor(utc(2026, 1, 15), 'MONTHLY')).toEqual(utc(2026, 2, 15));
    expect(periodEndFor(utc(2026, 1, 15), 'YEARLY')).toEqual(utc(2027, 1, 15));
  });
});

describe('daysBetween', () => {
  it('counts whole days', () => {
    expect(daysBetween(utc(2026, 1, 1), utc(2026, 1, 31))).toBe(30);
    expect(daysBetween(utc(2026, 1, 1), utc(2026, 1, 1))).toBe(0);
  });

  it('rounds rather than floors, so a DST period is not a day short', () => {
    // 29 days 23 hours. Flooring gives 29 and silently shortens one period a
    // year; rounding gives the 30 a human would count.
    const from = utc(2026, 3, 1);
    const to = new Date(from.getTime() + 29 * 86_400_000 + 23 * 3_600_000);
    expect(daysBetween(from, to)).toBe(30);
  });

  it('never goes negative', () => {
    expect(daysBetween(utc(2026, 2, 1), utc(2026, 1, 1))).toBe(0);
  });
});

describe('unusedValue', () => {
  const period = { periodStart: utc(2026, 1, 1), periodEnd: utc(2026, 1, 31) };

  it('is the whole amount on day one and nothing on the last day', () => {
    expect(unusedValue({ amountMinor: 300_000, ...period, at: utc(2026, 1, 1) }).amountMinor).toBe(300_000);
    expect(unusedValue({ amountMinor: 300_000, ...period, at: utc(2026, 1, 31) }).amountMinor).toBe(0);
  });

  it('is proportional to the days remaining', () => {
    // 20 of 30 days left on a ₹3,000 month.
    const result = unusedValue({ amountMinor: 300_000, ...period, at: utc(2026, 1, 11) });
    expect(result.daysTotal).toBe(30);
    expect(result.daysRemaining).toBe(20);
    expect(result.daysUsed).toBe(10);
    expect(result.amountMinor).toBe(200_000);
  });

  it('rounds to whole minor units and never returns a fraction', () => {
    // ₹999.99 over 30 days with 7 left: 99999 × 7 / 30 = 23333.1
    const result = unusedValue({ amountMinor: 99_999, ...period, at: utc(2026, 1, 24) });
    expect(result.amountMinor).toBe(23_333);
    expect(Number.isInteger(result.amountMinor)).toBe(true);
  });

  it('clamps a date after the period ends to zero rather than going negative', () => {
    expect(unusedValue({ amountMinor: 300_000, ...period, at: utc(2026, 3, 1) }).amountMinor).toBe(0);
  });

  it('returns zero for a zero-length period instead of dividing by zero', () => {
    const result = unusedValue({
      amountMinor: 300_000,
      periodStart: utc(2026, 1, 1),
      periodEnd: utc(2026, 1, 1),
      at: utc(2026, 1, 1),
    });
    expect(result.amountMinor).toBe(0);
    expect(Number.isNaN(result.amountMinor)).toBe(false);
  });
});

describe('prorateChange', () => {
  const period = { periodStart: utc(2026, 1, 1), periodEnd: utc(2026, 1, 31) };

  it('charges the difference on an upgrade, not the full new price', () => {
    // ₹1,000 → ₹3,000 with 20 of 30 days left.
    const result = prorateChange({
      currentAmountMinor: 100_000,
      nextAmountMinor: 300_000,
      ...period,
      at: utc(2026, 1, 11),
    });

    expect(result.direction).toBe('upgrade');
    expect(result.creditMinor).toBe(66_667); // 100000 × 20/30
    expect(result.chargeMinor).toBe(200_000); // 300000 × 20/30
    expect(result.netMinor).toBe(133_333);
  });

  it('owes the customer money on a downgrade', () => {
    const result = prorateChange({
      currentAmountMinor: 300_000,
      nextAmountMinor: 100_000,
      ...period,
      at: utc(2026, 1, 11),
    });

    expect(result.direction).toBe('downgrade');
    expect(result.netMinor).toBe(-133_333);
  });

  it('is symmetric — upgrading and immediately reversing nets to zero', () => {
    const at = utc(2026, 1, 11);
    const up = prorateChange({
      currentAmountMinor: 100_000,
      nextAmountMinor: 300_000,
      ...period,
      at,
    });
    const down = prorateChange({
      currentAmountMinor: 300_000,
      nextAmountMinor: 100_000,
      ...period,
      at,
    });

    // Both sides use the same day count, so neither direction can favour us.
    expect(up.netMinor + down.netMinor).toBe(0);
  });

  it('charges nothing on the last day of a period', () => {
    const result = prorateChange({
      currentAmountMinor: 100_000,
      nextAmountMinor: 300_000,
      ...period,
      at: utc(2026, 1, 31),
    });
    expect(result.netMinor).toBe(0);
  });

  it('never charges more than the full price of the new plan', () => {
    for (let day = 1; day <= 31; day += 1) {
      const result = prorateChange({
        currentAmountMinor: 0,
        nextAmountMinor: 300_000,
        ...period,
        at: utc(2026, 1, day),
      });
      expect(result.netMinor).toBeLessThanOrEqual(300_000);
      expect(result.netMinor).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('overageFor', () => {
  it('is zero inside the quota', () => {
    expect(
      overageFor({ used: 900, included: 1000, blockSize: 1000, pricePerBlockMinor: 50_000 }).amountMinor,
    ).toBe(0);
  });

  it('is zero exactly at the quota', () => {
    expect(
      overageFor({ used: 1000, included: 1000, blockSize: 1000, pricePerBlockMinor: 50_000 }).amountMinor,
    ).toBe(0);
  });

  it('rounds a partial block up to a whole one', () => {
    // One message over bills a full block. Billing 0.001 of a block would be
    // more precise and would produce a line nobody can reproduce.
    const result = overageFor({
      used: 1001,
      included: 1000,
      blockSize: 1000,
      pricePerBlockMinor: 50_000,
    });
    expect(result.excess).toBe(1);
    expect(result.blocks).toBe(1);
    expect(result.amountMinor).toBe(50_000);
  });

  it('bills whole blocks as expected', () => {
    const result = overageFor({
      used: 4500,
      included: 1000,
      blockSize: 1000,
      pricePerBlockMinor: 50_000,
    });
    expect(result.blocks).toBe(4); // 3500 excess → 4 blocks
    expect(result.amountMinor).toBe(200_000);
  });

  it('handles per-unit pricing', () => {
    const result = overageFor({ used: 130, included: 100, blockSize: 1, pricePerBlockMinor: 200 });
    expect(result.blocks).toBe(30);
    expect(result.amountMinor).toBe(6_000);
  });

  /**
   * A plan that leaves the overage price at zero has a quota that is a ceiling,
   * not a meter. This is the safe default: a customer must not be able to run
   * up a bill they never agreed to because a loop went wrong.
   */
  it('charges nothing when the plan has no overage price', () => {
    expect(
      overageFor({ used: 999_999, included: 1000, blockSize: 1000, pricePerBlockMinor: 0 }).amountMinor,
    ).toBe(0);
  });

  it('treats a zero quota as everything being chargeable', () => {
    const result = overageFor({ used: 50, included: 0, blockSize: 1, pricePerBlockMinor: 100 });
    expect(result.amountMinor).toBe(5_000);
  });
});

describe('addDays', () => {
  it('adds days without mutating its argument', () => {
    const start = utc(2026, 1, 1);
    expect(addDays(start, 14)).toEqual(utc(2026, 1, 15));
    expect(start).toEqual(utc(2026, 1, 1));
  });
});
