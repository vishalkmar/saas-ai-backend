import { env } from '../config/env.js';
import { sendAlert } from './alerts.js';
import { createLogger } from './logger.js';
import { incCounter } from './metrics.js';

const log = createLogger('observability');

/**
 * Error-tracking seam (Phase 0 module 0.14), with alerting (Phase 32).
 *
 * Every unexpected error in the codebase goes through `captureException`: the
 * error handler for a 5xx, the scheduler for a failed job, the process
 * handlers for a crash. Three things happen to it:
 *
 * 1. it is counted (`errors_captured_total`, by kind), so a dashboard can graph
 *    the error rate without parsing logs;
 * 2. it is sent as an alert, throttled per fingerprint (src/lib/alerts.js);
 * 3. it goes to an error tracker, if one is wired in with `setReporter`.
 *
 * Sentry is still not a dependency — an SDK before there is a DSN to send to
 * buys nothing but install weight. Wiring it is a change to this file only:
 *
 *   import * as Sentry from '@sentry/node';
 *   Sentry.init({ dsn: env.SENTRY_DSN, tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE, release: env.RELEASE });
 *   setReporter((err, context) => Sentry.captureException(err, { extra: context }));
 */
let reporter = null;

export function initObservability() {
  if (!env.SENTRY_DSN) {
    log.debug('SENTRY_DSN not set — errors are logged, counted and alerted on, not tracked');
    return;
  }
  log.warn('SENTRY_DSN is set but no error-tracking SDK is installed yet (Phase 0 module 0.14)');
}

/** What makes two errors "the same problem" for alert throttling. */
function fingerprintOf(error, context) {
  if (context.job) return `job:${context.job}`;
  if (context.kind) return `process:${context.kind}`;
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return `error:${name}:${message.slice(0, 120)}`;
}

function kindOf(context) {
  if (context.job) return 'job';
  if (context.kind) return 'process';
  return 'request';
}

/**
 * @param {unknown} error
 * @param {Record<string, unknown>} [context]
 * @returns {Promise<unknown>} settles when the alert has been sent or given up
 *   on; callers that are about to exit await it, everyone else ignores it.
 */
export function captureException(error, context = {}) {
  incCounter('errors_captured_total', 'Unexpected errors: 5xx responses, failed jobs, crashes.', {
    kind: kindOf(context),
  });

  if (reporter) {
    try {
      reporter(error, context);
    } catch (reportingError) {
      log.error({ err: reportingError }, 'Error reporter itself failed');
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  const where = context.job
    ? `Scheduled job ${context.job} failed`
    : context.kind
      ? `API process crashed (${context.kind})`
      : `Server error on ${String(context.path ?? 'a request').split('?')[0]}`;

  return sendAlert({
    fingerprint: fingerprintOf(error, context),
    title: where,
    detail: [message, context.requestId ? `request ${context.requestId}` : null].filter(Boolean).join(' — '),
    severity: context.kind || context.job ? 'critical' : 'warning',
  }).catch(() => undefined);
}

/** @param {(error: unknown, context: Record<string, unknown>) => void} fn */
export function setReporter(fn) {
  reporter = fn;
}

/**
 * Last-resort handlers. An unhandled rejection leaves the process in an unknown
 * state, so we report it and let the platform restart us rather than limping on.
 * The alert is awaited first: a crash nobody hears about restarts quietly into
 * the same crash.
 */
export function installProcessHandlers({ onShutdown } = {}) {
  process.on('unhandledRejection', async (reason) => {
    log.fatal({ err: reason }, 'Unhandled promise rejection');
    await captureException(reason, { kind: 'unhandledRejection' });
    void onShutdown?.(1);
  });

  process.on('uncaughtException', async (error) => {
    log.fatal({ err: error }, 'Uncaught exception');
    await captureException(error, { kind: 'uncaughtException' });
    void onShutdown?.(1);
  });
}
