import { once } from 'node:events';

/**
 * The load-test harness (Phase 32, module 32.02).
 *
 * A real HTTP server on an ephemeral port and a fixed number of concurrent
 * workers pulling from one queue of requests — closed-loop load, the shape a
 * pool of clients produces. supertest is not used: it opens a server per
 * request, which measures supertest.
 *
 * Results are printed as one line per scenario and returned for assertions.
 * The thresholds the scenarios assert are the launch SLOs in
 * docs/load-testing.md; the numbers measured are recorded there too.
 */

/** @param {import('express').Express} app */
export async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
      }),
  };
}

const percentile = (sorted, p) => {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
};

/**
 * @template T
 * @param {object} options
 * @param {string} options.name
 * @param {number} options.concurrency   requests in flight at once
 * @param {(() => Promise<T>)[]} options.tasks  each resolves to `{status}` or throws
 * @returns {Promise<{name: string, total: number, ok: number, statuses: Record<string, number>,
 *   errors: string[], p50: number, p95: number, p99: number, max: number, rps: number,
 *   seconds: number, results: T[]}>}
 */
export async function runLoad({ name, concurrency, tasks }) {
  const latencies = [];
  /** @type {{index: number, startMs: number, ms: number}[]} */
  const timeline = [];
  const statuses = {};
  const errors = [];
  const results = new Array(tasks.length);
  let next = 0;

  const started = performance.now();

  // Event-loop lag: a stall inside this process (synchronous work, GC) shows
  // up here; a stall in the database does not.
  let lagMax = 0;
  let tick = performance.now();
  const lagTimer = setInterval(() => {
    const now = performance.now();
    lagMax = Math.max(lagMax, now - tick - 50);
    tick = now;
  }, 50);

  async function worker() {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      const t0 = performance.now();
      try {
        const result = await tasks[index]();
        latencies.push(performance.now() - t0);
        timeline.push({ index, startMs: Math.round(t0 - started), ms: Math.round(performance.now() - t0) });
        results[index] = result;
        const status = String(result?.status ?? 'ok');
        statuses[status] = (statuses[status] ?? 0) + 1;
      } catch (error) {
        latencies.push(performance.now() - t0);
        errors.push(error.message);
        statuses.error = (statuses.error ?? 0) + 1;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  clearInterval(lagTimer);

  const seconds = (performance.now() - started) / 1000;
  const sorted = [...latencies].sort((a, b) => a - b);
  const round = (ms) => Math.round(ms);

  const summary = {
    name,
    total: tasks.length,
    ok: Object.entries(statuses)
      .filter(([status]) => /^2\d\d$/.test(status) || status === 'ok')
      .reduce((sum, [, count]) => sum + count, 0),
    statuses,
    errors: errors.slice(0, 5),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.at(-1) ?? 0),
    rps: Math.round((tasks.length / seconds) * 10) / 10,
    seconds: Math.round(seconds * 100) / 100,
    // When the slow ones started tells a cold start (all at 0 ms) from a stall
    // in the middle of a run (clustered later) at a glance.
    slowest: [...timeline].sort((a, b) => b.ms - a.ms).slice(0, 5),
    eventLoopLagMaxMs: Math.round(lagMax),
    results,
  };

  // The one line a person reads after `npm run test:load`.
  console.log(
    `[load] ${name}: ${summary.total} req @ ${concurrency} concurrent — ` +
      `p50 ${summary.p50} ms, p95 ${summary.p95} ms, p99 ${summary.p99} ms, max ${summary.max} ms, ` +
      `${summary.rps} req/s, statuses ${JSON.stringify(statuses)}`,
  );
  if (summary.p99 > 4 * Math.max(summary.p50, 1)) {
    console.log(
      `[load] ${name}: long tail — event-loop lag max ${summary.eventLoopLagMaxMs} ms, ` +
        `slowest ${JSON.stringify(summary.slowest)}`,
    );
  }

  return summary;
}

/** `fetch` that resolves to `{status, body}` and never throws on a 4xx/5xx. */
export async function call(url, { method = 'GET', headers = {}, body, raw } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(body || raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}
