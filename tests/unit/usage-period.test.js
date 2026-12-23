import { describe, expect, it } from 'vitest';

import { usagePeriodFor } from '../../src/services/usage-period.service.js';

/**
 * Phase 48.1 — the usage month every monthly allowance is counted over.
 */
const at = (iso) => new Date(iso);
const iso = (period) => [period.start.toISOString(), period.end.toISOString()];

describe('usagePeriodFor', () => {
  it('is the calendar month in UTC without a subscription', () => {
    expect(iso(usagePeriodFor(null, at('2026-12-23T18:30:00Z')))).toEqual([
      '2026-12-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
    ]);
  });

  it('follows the subscription’s start day, keeping its time of day', () => {
    const anchor = at('2026-11-15T09:30:00Z');
    expect(iso(usagePeriodFor(anchor, at('2026-12-23T00:00:00Z')))).toEqual([
      '2026-12-15T09:30:00.000Z',
      '2027-01-15T09:30:00.000Z',
    ]);
    // Just before the boundary is still the previous month; on it is the next.
    expect(iso(usagePeriodFor(anchor, at('2026-12-15T09:29:59.999Z')))[0]).toBe('2026-11-15T09:30:00.000Z');
    expect(iso(usagePeriodFor(anchor, at('2026-12-15T09:30:00Z')))[0]).toBe('2026-12-15T09:30:00.000Z');
  });

  it('falls on the last day of a shorter month and returns to the 31st after', () => {
    const anchor = at('2026-01-31T00:00:00Z');
    expect(iso(usagePeriodFor(anchor, at('2026-02-28T12:00:00Z')))).toEqual([
      '2026-02-28T00:00:00.000Z',
      '2026-03-31T00:00:00.000Z',
    ]);
    expect(iso(usagePeriodFor(anchor, at('2026-04-10T00:00:00Z')))).toEqual([
      '2026-03-31T00:00:00.000Z',
      '2026-04-30T00:00:00.000Z',
    ]);
    // A leap year's February.
    expect(iso(usagePeriodFor(anchor, at('2028-02-29T10:00:00Z')))[0]).toBe('2028-02-29T00:00:00.000Z');
  });

  it('slices a yearly subscription into months, so a monthly allowance stays monthly', () => {
    const anchor = at('2026-03-10T00:00:00Z'); // a yearly plan's period start
    expect(iso(usagePeriodFor(anchor, at('2026-08-20T00:00:00Z')))).toEqual([
      '2026-08-10T00:00:00.000Z',
      '2026-09-10T00:00:00.000Z',
    ]);
  });

  it('works for moments before the anchor and across years', () => {
    const anchor = at('2026-06-05T00:00:00Z');
    expect(iso(usagePeriodFor(anchor, at('2026-06-01T00:00:00Z')))[0]).toBe('2026-05-05T00:00:00.000Z');
    expect(iso(usagePeriodFor(anchor, at('2029-01-04T23:59:59Z')))[0]).toBe('2028-12-05T00:00:00.000Z');
  });

  it('always contains the moment it was asked about', () => {
    const anchor = at('2026-01-31T17:45:00Z');
    for (let day = 0; day < 800; day += 7) {
      const moment = new Date(Date.UTC(2026, 0, 1) + day * 86_400_000 + 3_600_000 * (day % 24));
      const period = usagePeriodFor(anchor, moment);
      expect(period.start.getTime()).toBeLessThanOrEqual(moment.getTime());
      expect(period.end.getTime()).toBeGreaterThan(moment.getTime());
    }
  });
});
