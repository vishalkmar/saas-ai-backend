import { afterEach, describe, expect, it } from 'vitest';

import { costOf, costRates, DEFAULT_RATES, resetCostRates } from '../../src/config/cost-model.js';

/**
 * Phase 29, module 29.04 — what a unit of usage costs the platform.
 *
 * The rates themselves are assumptions (docs/cost-model.md). What is tested is
 * the arithmetic and the override: a wrong rate is a business conversation, a
 * wrong multiplication is a bug.
 */

afterEach(() => {
  resetCostRates(undefined);
});

describe('costOf', () => {
  it('prices tokens per million, separately for input and output, by model', () => {
    const rate = DEFAULT_RATES.models['nvidia/nemotron-3.5-lightning-30b-a3b'];

    expect(costOf('TOKENS_IN', 1_000_000, 'nvidia/nemotron-3.5-lightning-30b-a3b')).toBe(rate.in);
    expect(costOf('TOKENS_OUT', 500_000, 'nvidia/nemotron-3.5-lightning-30b-a3b')).toBe(rate.out / 2);
  });

  it('prices an unknown model at the default rate rather than at nothing', () => {
    expect(costOf('TOKENS_IN', 1_000_000, 'someone/new-model')).toBe(DEFAULT_RATES.defaultModel.in);
    expect(costOf('TOKENS_OUT', 1_000_000, null)).toBe(DEFAULT_RATES.defaultModel.out);
  });

  it('keeps fractions of a paisa, so a single call is not rounded to zero', () => {
    const oneCall = costOf('TOKENS_IN', 800, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(oneCall).toBeGreaterThan(0);
    expect(oneCall).toBeLessThan(1);
  });

  it('prices minutes, embeddings and a day of storage', () => {
    expect(costOf('CALL_MINUTES', 3)).toBe(3 * DEFAULT_RATES.CALL_MINUTES);
    expect(costOf('EMBEDDINGS', 2_000_000)).toBe(2 * DEFAULT_RATES.EMBEDDINGS);
    // A monthly rate applied to one day's snapshot.
    expect(costOf('STORAGE_MB', 300)).toBeCloseTo((300 * DEFAULT_RATES.STORAGE_MB) / 30);
  });

  it('does not price messages, documents or reports — their model calls are already priced', () => {
    for (const metric of ['MESSAGES', 'DOCUMENTS_INGESTED', 'REPORTS_GENERATED']) {
      expect(costOf(metric, 1000)).toBe(0);
    }
  });
});

describe('COST_RATES', () => {
  it('overrides individual rates and keeps the rest', () => {
    resetCostRates(JSON.stringify({ CALL_MINUTES: 250, models: { 'x/y': { in: 1, out: 2 } } }));

    expect(costRates().CALL_MINUTES).toBe(250);
    expect(costRates().EMBEDDINGS).toBe(DEFAULT_RATES.EMBEDDINGS);
    expect(costOf('TOKENS_OUT', 1_000_000, 'x/y')).toBe(2);
    // Built-in models survive an override that adds one.
    expect(costRates().models['nvidia/nemotron-3.5-lightning-30b-a3b']).toBeDefined();
  });

  it('falls back to the defaults on invalid JSON instead of breaking metering', () => {
    resetCostRates('{not json');
    expect(costRates().CALL_MINUTES).toBe(DEFAULT_RATES.CALL_MINUTES);
  });
});
