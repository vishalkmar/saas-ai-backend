import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('observability');

/**
 * Error-tracking seam (Phase 0 module 0.14).
 *
 * Sentry is not a dependency yet — adding an SDK before there is a DSN to send
 * to buys nothing but install weight. Everything in the codebase calls
 * `captureException`, so wiring Sentry later is a change to this file only:
 *
 *   import * as Sentry from '@sentry/node';
 *   Sentry.init({ dsn: env.SENTRY_DSN, tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE });
 *   reporter = (err, context) => Sentry.captureException(err, { extra: context });
 */
let reporter = null;

export function initObservability() {
  if (!env.SENTRY_DSN) {
    log.debug('SENTRY_DSN not set — errors will only be logged locally');
    return;
  }
  log.warn('SENTRY_DSN is set but no error-tracking SDK is installed yet (Phase 0 module 0.14)');
}

/**
 * @param {unknown} error
 * @param {Record<string, unknown>} [context]
 */
export function captureException(error, context = {}) {
  if (reporter) {
    try {
      reporter(error, context);
    } catch (reportingError) {
      log.error({ err: reportingError }, 'Error reporter itself failed');
    }
  }
}

/** @param {(error: unknown, context: Record<string, unknown>) => void} fn */
export function setReporter(fn) {
  reporter = fn;
}

/**
 * Last-resort handlers. An unhandled rejection leaves the process in an unknown
 * state, so we report it and let the platform restart us rather than limping on.
 */
export function installProcessHandlers({ onShutdown } = {}) {
  process.on('unhandledRejection', (reason) => {
    log.fatal({ err: reason }, 'Unhandled promise rejection');
    captureException(reason, { kind: 'unhandledRejection' });
    void onShutdown?.(1);
  });

  process.on('uncaughtException', (error) => {
    log.fatal({ err: error }, 'Uncaught exception');
    captureException(error, { kind: 'uncaughtException' });
    void onShutdown?.(1);
  });
}
