#!/usr/bin/env node
/**
 * Chat load against a deployed environment (Phase 32, module 32.02).
 *
 *   LOAD_API_KEYS=sk_test_a,sk_test_b node scripts/load-chat.mjs https://api.staging.example.com \
 *     --requests 200 --concurrency 10 --question "What is your refund policy?"
 *
 * The in-repo load suite (`npm run test:load`) stubs the model so it measures
 * the platform alone. This is the other half: the real model, the real
 * network, the real database — so it **costs tokens** and is meant for
 * staging, before a launch or a model change. Never point it at production.
 *
 * Use several keys from different test workspaces: one key is held to its own
 * per-minute budget, and one address to RATE_LIMIT_MAX (docs/load-testing.md).
 */
import { runLoad, call } from '../tests/load/harness.js';

const args = process.argv.slice(2);
const base = (args.find((arg) => !arg.startsWith('--')) ?? '').replace(/\/+$/, '');
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const keys = (process.env.LOAD_API_KEYS ?? '')
  .split(',')
  .map((key) => key.trim())
  .filter(Boolean);
if (!base || keys.length === 0) {
  console.error(
    'Usage: LOAD_API_KEYS=key1,key2 node scripts/load-chat.mjs <api base url> [--requests N] [--concurrency N] [--question Q]',
  );
  process.exit(2);
}
if (/prod/i.test(base) && process.env.I_KNOW_THIS_IS_PRODUCTION !== 'yes') {
  console.error('That looks like production. This script spends real tokens and real quota. Refusing.');
  process.exit(2);
}

const requests = Number(option('requests', 100));
const concurrency = Number(option('concurrency', 10));
const question = option('question', 'What is your refund policy?');

const tasks = Array.from(
  { length: requests },
  (_, i) => () =>
    call(`${base}/v1/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${keys[i % keys.length]}` },
      body: { question },
    }),
);

const summary = await runLoad({ name: `POST ${base}/v1/chat`, concurrency, tasks });
const answered = summary.results.filter((res) => res?.body?.data?.answered === true).length;
console.log(
  `answered ${answered}/${summary.ok} successful responses; errors: ${JSON.stringify(summary.errors)}`,
);

// SLO for the full round trip with a real model: docs/load-testing.md.
const failed = summary.ok < summary.total * 0.99 || summary.p95 > 8000;
process.exit(failed ? 1 : 0);
