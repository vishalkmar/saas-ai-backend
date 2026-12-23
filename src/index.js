import { createApp } from './app.js';
import { env, isProduction } from './config/env.js';
import { registerAllJobs } from './jobs/index.js';
import { logger } from './lib/logger.js';
import { applyMigrations } from './lib/migrate.js';
import { syncAdminCatalogue } from './services/admin-access.service.js';
import { syncTenantCatalogue } from './services/tenant-access.service.js';
import { initObservability, installProcessHandlers } from './lib/observability.js';
import { connectDatabase, disconnectDatabase } from './lib/prisma.js';
import { stopOcr } from './lib/media/ocr.js';
import { startIngestionWorker, stopQueue } from './lib/queue.js';
import { startScheduler, stopScheduler } from './lib/scheduler.js';
import { startApiMetering, stopApiMetering } from './services/api-metering.service.js';
import { startTelegramPoller, stopTelegramPoller } from './services/telegram-channel.service.js';
// Registers the pipeline's stages and the queue handler as a side effect of
// being imported, so the worker started below has something to run.
import { runIngestionSweep } from './services/ingestion.service.js';
import './services/parsing.service.js';
import './services/embedding.service.js';

const SHUTDOWN_TIMEOUT_MS = 15_000;

async function main() {
  initObservability();

  /*
   * Migrations first, before anything connects or serves.
   *
   * This is what makes deploying just "start the server": the code and the
   * schema it needs ship together and cannot separate. It throws on failure,
   * and `main().catch` below exits — an API answering requests against a schema
   * it was not built for corrupts data quietly, which is worse than being down
   * loudly.
   */
  await applyMigrations();

  await connectDatabase();

  // The permission rows custom roles point at, and the built-in roles, from
  // the code that defines them (Phase 40.1).
  await syncAdminCatalogue();
  await syncTenantCatalogue();

  /*
   * Jobs are registered on every instance so the admin console can list them
   * and trigger one by hand, but the cron timers only start where
   * SCHEDULER_ENABLED is set. Registration is free; running is the part that
   * needs to happen in exactly one place.
   */
  registerAllJobs();
  startScheduler();
  // Phase 48.13: API call counts are written every few seconds.
  startApiMetering();

  /*
   * The ingestion worker, unlike the cron timers, runs on *every* instance.
   *
   * Scheduled jobs must run once across the fleet — charging a card twice is
   * unrecoverable — but ingestion is a work queue, and the whole point of a
   * queue is that more consumers means more throughput. BullMQ hands each job
   * to exactly one of them, and without Redis this is a no-op and the sweep
   * does the work instead.
   */
  startIngestionWorker();
  /*
   * 2026-12-22: without the scheduler (a developer's machine), failed jobs were
   * never retried — a database whose reads timed out stayed half-learned. Here
   * the sweep runs in-process; in production the scheduler does it, once.
   */
  if (!env.SCHEDULER_ENABLED && !isProduction) {
    // Chained, not on an interval, so two sweeps can never overlap.
    const sweep = () =>
      runIngestionSweep({ limit: 5 })
        .catch((error) => logger.warn({ err: error }, 'The development ingestion sweep failed'))
        .finally(() => setTimeout(sweep, 60_000).unref());
    setTimeout(sweep, 60_000).unref();
  }

  // Telegram bots on a deployment Telegram cannot reach (no public HTTPS)
  // fetch their updates; with a public address this does nothing.
  startTelegramPoller();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    // `env` is already on the logger's base object — repeating it here emitted
    // a duplicate JSON key, which aggregators resolve arbitrarily.
    logger.info({ port: env.PORT, publicUrl: env.API_PUBLIC_URL }, `API listening on port ${env.PORT}`);
  });

  let shuttingDown = false;

  /**
   * Graceful shutdown: stop accepting connections, let in-flight requests
   * finish, then close the DB pool. The hard timeout exists because a hung
   * keep-alive socket would otherwise block a deploy indefinitely.
   * @param {number} code
   */
  async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down…');

    // Before the server stops accepting connections, so a job cannot start
    // against a database that is about to close underneath it.
    stopScheduler();
    stopTelegramPoller();
    // `close()` waits for jobs already running to finish, so a document being
    // scanned during a deploy is not abandoned half-way.
    await stopQueue();
    // A live WASM instance. Left running, it holds the process open and looks
    // exactly like a hung job to whoever is watching the deploy.
    await stopOcr();

    const forceExit = setTimeout(() => {
      logger.fatal('Graceful shutdown timed out — forcing exit');
      process.exit(code || 1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close(async () => {
      try {
        // Counted calls not yet written go in before the connection closes.
        await stopApiMetering();
        await disconnectDatabase();
      } catch (error) {
        logger.error({ err: error }, 'Failed to close the database connection');
      }
      clearTimeout(forceExit);
      process.exit(code);
    });
  }

  installProcessHandlers({ onShutdown: shutdown });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      logger.info({ signal }, 'Received shutdown signal');
      void shutdown(0);
    });
  }
}

main().catch((error) => {
  logger.fatal({ err: error }, 'Failed to start the API');
  process.exit(1);
});
