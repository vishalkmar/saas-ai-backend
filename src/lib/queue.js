import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';

import { env, isTest } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('queue');

/**
 * The ingestion queue (module 13.06).
 *
 * ## Two halves, deliberately
 *
 * The **row in `ingestion_jobs` is the job.** BullMQ is a doorbell: it tells a
 * worker "there is something to do, now" instead of the worker finding out on
 * its next sweep. Everything BullMQ knows is reconstructible from the table;
 * nothing in the table depends on BullMQ having remembered anything.
 *
 * That split is what makes Redis genuinely optional rather than
 * optional-until-it-matters. With `REDIS_URL` set you get prompt pickup and
 * real concurrency. Without it the scheduler's sweep runs the same handler over
 * the same rows a minute later. A customer waiting sixty seconds for a document
 * to start parsing is a worse product; a customer whose document vanished
 * because Redis was flushed is a worse company.
 *
 * ## Why not `bullmq`'s own retry/backoff
 *
 * Because then the retry count lives in Redis and the customer-visible status
 * lives in Postgres, and the two disagree the first time Redis is restarted.
 * Attempts and backoff are columns; BullMQ is told to try once and to leave the
 * bookkeeping alone.
 */

const QUEUE_NAME = 'ingestion';

let connection = null;
let queue = null;
let worker = null;
/** @type {(jobId: string) => Promise<void>} */
let handler = null;

/** @returns {boolean} whether prompt dispatch is available. */
export function isQueueEnabled() {
  return Boolean(env.REDIS_URL) && !isTest;
}

/**
 * BullMQ requires `maxRetriesPerRequest: null` on the connection it blocks on —
 * a blocking `BRPOPLPUSH` that ioredis gives up on looks to BullMQ like a lost
 * job. It throws at construction if this is wrong, which is preferable to the
 * silence it would otherwise produce.
 */
function getConnection() {
  connection ??= new IORedis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: false,
  });
  return connection;
}

function getQueue() {
  if (!isQueueEnabled()) return null;
  queue ??= new Queue(QUEUE_NAME, {
    connection: getConnection(),
    defaultJobOptions: {
      // One attempt. The `attempt` column decides whether there is another,
      // and it is the one the customer's screen reads.
      attempts: 1,
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 24 * 3600 },
    },
  });
  return queue;
}

/**
 * Ring the doorbell for a job that is already in the table.
 *
 * Failure here is logged, never thrown: the row exists, the sweep will find it,
 * and turning a Redis hiccup into a failed upload would undo the entire point
 * of writing the row first.
 *
 * @param {string} jobId
 * @param {number} [delayMs]
 */
export async function enqueueIngestion(jobId, delayMs = 0) {
  const q = getQueue();
  if (!q) return { dispatched: false, reason: isTest ? 'test' : 'no-redis' };

  try {
    await q.add('ingest', { jobId }, { jobId, delay: delayMs });
    return { dispatched: true };
  } catch (error) {
    log.warn({ err: error, jobId }, 'Could not dispatch to Redis; the sweep will pick this up');
    return { dispatched: false, reason: 'dispatch-failed' };
  }
}

/**
 * Register what a job actually does. Called once at start-up by
 * `ingestion.service.js`, which owns the pipeline — this module owns only the
 * transport, and keeping the two apart is what lets the sweep and the worker
 * share one code path.
 *
 * @param {(jobId: string) => Promise<void>} fn
 */
export function setIngestionHandler(fn) {
  handler = fn;
}

/** Start consuming. No-op without Redis — the scheduler sweep covers that case. */
export function startIngestionWorker() {
  if (!isQueueEnabled()) {
    log.info('No REDIS_URL: ingestion runs on the scheduler sweep instead of a worker');
    return null;
  }
  if (worker) return worker;
  if (!handler) throw new Error('startIngestionWorker() before setIngestionHandler()');

  worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      await handler(job.data.jobId);
    },
    { connection: getConnection(), concurrency: env.INGESTION_CONCURRENCY },
  );

  worker.on('failed', (job, error) => {
    // The handler records the failure on the row itself; this is the transport
    // saying it noticed, which matters when the handler is what threw.
    log.error({ err: error, jobId: job?.data?.jobId }, 'An ingestion job threw');
  });

  log.info({ concurrency: env.INGESTION_CONCURRENCY }, 'Ingestion worker started');
  return worker;
}

/**
 * Shut down cleanly. Called from the process' own SIGTERM path.
 *
 * The handles are taken and cleared *before* anything is awaited. Clearing them
 * afterwards would let a second shutdown — or a request that arrives while
 * `close()` is in flight — see a worker that is already closing and try to use
 * it.
 */
export async function stopQueue() {
  const [closingWorker, closingQueue, closingConnection] = [worker, queue, connection];
  worker = null;
  queue = null;
  connection = null;

  // `close()` waits for jobs already running to finish, so a file being scanned
  // during a deploy is not abandoned half-way.
  await closingWorker?.close().catch(() => {});
  await closingQueue?.close().catch(() => {});
  closingConnection?.disconnect();
}
