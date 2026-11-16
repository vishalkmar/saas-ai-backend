import { createLogger } from '../lib/logger.js';
import { env } from './env.js';

const log = createLogger('cost-model');

/**
 * What it costs the platform to serve a tenant (module 29.04).
 *
 * Every rate here is an **assumption**, written down so it can be argued with.
 * `docs/cost-model.md` explains where each number comes from and what it leaves
 * out. Rates can be changed without a deploy through `COST_RATES` (JSON), and
 * the hourly rollup recomputes today and yesterday — so a correction shows up
 * within the hour, and older days keep the rate they were costed at.
 *
 * ## Units
 *
 * Money is paise, as everywhere else. A single model call costs a fraction of
 * a paisa, so rates are **paise per million tokens** and costs are carried as
 * fractional numbers until a day's total is rounded once, in the rollup.
 * Rounding each call would round every one of them to zero.
 *
 * ## What is not in here
 *
 * Things that cost the same whatever a tenant does — the database plan, the
 * servers, Brevo's monthly fee. They are overheads, not a tenant's cost, and
 * spreading them evenly would make every small customer look unprofitable.
 */

/**
 * @typedef {object} Rates
 * @property {{ in: number, out: number }} defaultModel       paise per 1M tokens
 * @property {Record<string, { in: number, out: number }>} models
 * @property {number} EMBEDDINGS          paise per 1M tokens
 * @property {number} CALL_MINUTES        paise per minute (speech-to-text + text-to-speech)
 * @property {number} STORAGE_MB          paise per MB per month
 */

/** @type {Rates} */
export const DEFAULT_RATES = Object.freeze({
  /*
   * A mid-sized hosted open model, at roughly US$0.20 in / US$0.80 out per
   * million tokens, converted at ₹85. Deliberately on the high side for the
   * models this platform uses: an overstated cost raises a margin alert that
   * turns out to be fine; an understated one hides a customer losing money.
   */
  defaultModel: { in: 1700, out: 6800 },
  models: {
    'nvidia/nemotron-3.5-lightning-30b-a3b': { in: 850, out: 3400 },
    'nvidia/nemotron-3-super-120b-a12b': { in: 1700, out: 6800 },
    'mistralai/mistral-large-4-1t-a52b': { in: 4250, out: 12_750 },
    'moonshotai/kimi-k2.6': { in: 5100, out: 21_250 },
  },
  // ~US$0.02 per million tokens.
  EMBEDDINGS: 170,
  // Speech-to-text (~US$0.006/min) plus text-to-speech for the replies.
  CALL_MINUTES: 100,
  // Object storage ~US$0.023 per GB-month.
  STORAGE_MB: 0.2,
});

let cached = null;
let source = env.COST_RATES;

/** The rates in force: the defaults, overlaid with `COST_RATES` if set. */
export function costRates() {
  if (cached) return cached;

  let override = {};
  if (source) {
    try {
      override = JSON.parse(source);
    } catch {
      // A typo in an env var must not take metering down. The defaults are a
      // reasonable answer; the log says why they are in use.
      log.error('COST_RATES is not valid JSON; using the default rates');
    }
  }

  cached = {
    ...DEFAULT_RATES,
    ...override,
    defaultModel: { ...DEFAULT_RATES.defaultModel, ...(override.defaultModel ?? {}) },
    models: { ...DEFAULT_RATES.models, ...(override.models ?? {}) },
  };
  return cached;
}

/** Test seam: re-read the rates, optionally from a different `COST_RATES` value. */
export function resetCostRates(raw = env.COST_RATES) {
  cached = null;
  source = raw;
}

/**
 * The cost, in fractional paise, of `quantity` of `metric`.
 *
 * `STORAGE_MB` is a monthly rate applied to a daily snapshot, so one day of
 * storage costs a thirtieth of the monthly figure.
 *
 * @param {string} metric   a `UsageMetric`
 * @param {number} quantity
 * @param {string|null} [model]
 * @param {Rates} [rates]
 */
export function costOf(metric, quantity, model = null, rates = costRates()) {
  if (!quantity) return 0;

  switch (metric) {
    case 'TOKENS_IN':
    case 'TOKENS_OUT': {
      const rate = (model && rates.models[model]) || rates.defaultModel;
      return (quantity * (metric === 'TOKENS_IN' ? rate.in : rate.out)) / 1_000_000;
    }
    case 'EMBEDDINGS':
      return (quantity * rates.EMBEDDINGS) / 1_000_000;
    case 'CALL_MINUTES':
      return quantity * rates.CALL_MINUTES;
    case 'STORAGE_MB':
      return (quantity * rates.STORAGE_MB) / 30;
    default:
      // Messages, documents and reports cost what their model calls cost,
      // and those are metered as tokens. Pricing them again would count twice.
      return 0;
  }
}
