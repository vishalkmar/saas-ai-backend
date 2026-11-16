import { randomUUID } from 'node:crypto';

import cron from 'node-cron';

import { env, isProduction, isTest } from '../config/env.js';
import { getRedis } from './counter-store.js';
import { createLogger } from './logger.js';
import { incCounter, setGauge } from './metrics.js';
import { captureException } from './observability.js';

const log = createLogger('scheduler');

/**
 * The scheduler every phase since Phase 4 has been deferring to.
 *
 * ## Why a lock, not just a cron
 *
 * Most of these jobs move money: raising invoices, suspending customers for
 * non-payment, charging cards. Run the API on two instances with a naive cron
 * and every one of them fires twice — a customer invoiced twice for the same
 * period, or dunned twice as fast as intended.
 *
 * So each run takes a **Redis lock** keyed on the job name and only proceeds if
 * it wins. Without Redis the lock cannot exist, and the scheduler says so
 * loudly rather than pretending: single instance is fine in development and is
 * a liability in production.
 *
 * ## Why it is off by default
 *
 * `SCHEDULER_ENABLED` must be set explicitly. A developer running the API
 * locally against a shared database should not silently start billing real
 * customers, and neither should a one-off container somebody spun up to debug
 * something.
 */

/** @type {Map<string, {schedule: string, handler: Function, lockTtlMs: number, task?: object}>} */
const jobs = new Map();

/** In-memory record of what ran, surfaced on the Admin infra screen. */
const history = [];
const HISTORY_LIMIT = 100;

/**
 * @param {object} params
 * @param {string} params.name         `area:job`, used as the lock key
 * @param {string} params.schedule     cron expression
 * @param {() => Promise<unknown>} params.handler
 * @param {number} [params.lockTtlMs]  must exceed the job's worst-case runtime
 * @param {string} params.description
 */
export function registerJob({
  name,
  schedule,
  handler,
  lockTtlMs = 10 * 60_000,
  description,
  supportsDryRun = false,
}) {
  if (!cron.validate(schedule)) {
    throw new Error(`Job "${name}" has an invalid cron expression: ${schedule}`);
  }
  if (jobs.has(name)) throw new Error(`Job "${name}" is already registered`);

  jobs.set(name, { schedule, handler, lockTtlMs, description, supportsDryRun });
}

/**
 * Take a lock for one run.
 *
 * `SET key value NX PX ttl` is the whole mechanism: whoever sets it first wins,
 * and the TTL means a crashed instance cannot hold the lock forever. The value
 * is a random token so a slow run cannot release a lock that has since expired
 * and been taken by somebody else.
 *
 * @returns {Promise<string|null>} the token to release with, or null if lost
 */
async function acquireLock(name, ttlMs) {
  const redis = getRedis();
  if (!redis) return 'no-lock';

  const token = randomUUID();
  const result = await redis.set(`scheduler:lock:${name}`, token, 'PX', ttlMs, 'NX');
  return result === 'OK' ? token : null;
}

async function releaseLock(name, token) {
  const redis = getRedis();
  if (!redis || token === 'no-lock') return;

  // Compare-and-delete, so a run that overran its TTL cannot delete the lock a
  // different instance now legitimately holds.
  const script = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end`;

  await redis.eval(script, 1, `scheduler:lock:${name}`, token).catch((error) => {
    log.warn({ err: error, job: name }, 'Failed to release a scheduler lock — it will expire');
  });
}

/**
 * Run one job now, respecting the lock. Also the manual-trigger path.
 *
 * `dryRun` asks the job to report what it would do and change nothing
 * (Phase 36). The admin endpoint always validated a `dryRun` flag that
 * defaulted to true, and never passed it on — so "run" ran for real, billing
 * jobs included. Now it reaches every job that supports it, and a job that
 * does not is refused a dry run rather than quietly run for real.
 */
export async function runJob(name, { force = false, dryRun = false } = {}) {
  const job = jobs.get(name);
  if (!job) throw new Error(`Unknown job: ${name}`);

  if (dryRun && !job.supportsDryRun) {
    return { job: name, skipped: true, reason: 'dry_run_not_supported', dryRun: true };
  }

  const token = force ? 'forced' : await acquireLock(name, job.lockTtlMs);

  if (!token) {
    log.debug({ job: name }, 'Another instance is running this job — skipping');
    return { job: name, skipped: true, reason: 'lock_held_elsewhere' };
  }

  const startedAt = Date.now();

  try {
    const result = await job.handler(dryRun ? { dryRun: true } : {});
    const entry = {
      job: name,
      status: 'ok',
      dryRun,
      durationMs: Date.now() - startedAt,
      result,
      ranAt: new Date().toISOString(),
    };

    record(entry);
    if (dryRun) {
      log.info({ job: name, result }, 'Scheduled job dry run finished');
      return entry;
    }
    countRun(name, 'ok');
    // Alert on this going stale, not only on failure: a job that silently
    // stopped running (scheduler off, lock stuck) never fails.
    setGauge(
      'scheduled_job_last_success_timestamp_seconds',
      'Unix time of the last successful run of each scheduled job on this instance.',
      { job: name },
      Math.floor(Date.now() / 1000),
    );
    log.info({ job: name, durationMs: entry.durationMs, result }, 'Scheduled job finished');
    return entry;
  } catch (error) {
    const entry = {
      job: name,
      status: 'failed',
      durationMs: Date.now() - startedAt,
      error: error.message,
      ranAt: new Date().toISOString(),
    };

    record(entry);
    countRun(name, 'failed');
    // A failing billing job is not a background curiosity — it means invoices
    // are not going out, so it is reported the same way a request error is.
    log.error({ err: error, job: name }, 'Scheduled job failed');
    captureException(error, { job: name });
    return entry;
  } finally {
    if (!force) await releaseLock(name, token);
  }
}

function countRun(job, status) {
  incCounter('scheduled_job_runs_total', 'Scheduled job runs on this instance, by outcome.', { job, status });
}

function record(entry) {
  history.unshift(entry);
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
}

export function getJobHistory() {
  return history;
}

export function listJobs() {
  return [...jobs.entries()].map(([name, job]) => ({
    name,
    schedule: job.schedule,
    description: job.description,
    supportsDryRun: job.supportsDryRun,
    lastRun: history.find((h) => h.job === name) ?? null,
  }));
}

/**
 * Start the cron timers.
 *
 * Called from `index.js` after the database is connected. Registration happens
 * at import time; starting is a separate, explicit step so that importing a
 * service never has the side effect of scheduling work.
 */
export function startScheduler() {
  if (isTest) return { started: false, reason: 'test' };

  if (!env.SCHEDULER_ENABLED) {
    log.info(
      { jobs: jobs.size },
      'Scheduler is disabled — set SCHEDULER_ENABLED=true on exactly one instance to run jobs',
    );
    return { started: false, reason: 'disabled' };
  }

  const hasLock = Boolean(getRedis());
  if (!hasLock && isProduction) {
    // Refusing is deliberate. Two instances both billing every customer is a
    // worse outcome than no billing at all, because the second one is
    // discovered by the customer.
    throw new Error(
      'SCHEDULER_ENABLED is set but REDIS_URL is not. Scheduled jobs move money and must not run ' +
        'on more than one instance without a distributed lock.',
    );
  }
  if (!hasLock) {
    log.warn('Scheduler running WITHOUT a distributed lock — safe only on a single instance');
  }

  for (const [name, job] of jobs) {
    job.task = cron.schedule(job.schedule, () => void runJob(name), {
      // Billing dates are business dates. Running "the 1st of the month" in UTC
      // when the business operates in IST bills a day early for half the year.
      timezone: env.SCHEDULER_TIMEZONE,
    });
  }

  log.info(
    { jobs: jobs.size, timezone: env.SCHEDULER_TIMEZONE, distributedLock: hasLock },
    'Scheduler started',
  );

  return { started: true, jobs: jobs.size };
}

export function stopScheduler() {
  for (const job of jobs.values()) job.task?.stop();
  log.info('Scheduler stopped');
}

/** Test seam. */
export function clearJobs() {
  stopScheduler();
  jobs.clear();
  history.length = 0;
}
