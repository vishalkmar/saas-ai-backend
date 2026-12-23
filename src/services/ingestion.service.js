import { randomUUID } from 'node:crypto';

import { env } from '../config/env.js';
import { NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { enqueueIngestion, setIngestionHandler } from '../lib/queue.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { scanBuffer } from '../lib/virus-scan.js';
import { emitEvent } from './notification.service.js';
import { recordUsage } from './usage.service.js';
import { trackLearned } from './storage-inventory.service.js';

const log = createLogger('ingestion');

/**
 * The ingestion pipeline (modules 13.05–13.07).
 *
 * ## One job, many stages, one row
 *
 * A data source moves `UPLOADED → SCANNING → PARSING → CHUNKING → EMBEDDING →
 * INDEXED`. Each stage is registered here by the phase that implements it, and
 * the runner walks them in order.
 *
 * **A stage nobody has registered ends the run cleanly.** Phase 13 owns
 * scanning; parsing arrives in Phase 14, chunking in 15, embedding in 17. Until
 * then the runner stops at the boundary, marks the job finished, and leaves the
 * data source in a status whose message names the phase that will move it.
 *
 * The alternative — leaving rows sitting in `PARSING` with nothing coming — is
 * a lie in the database that looks exactly like a stuck queue, and the person
 * who has to tell them apart at 2am has no way to.
 *
 * ## The claim, and what happens when a worker dies
 *
 * Claiming is a conditional `updateMany`: a worker takes a job only if it is
 * still `QUEUED`, and Postgres decides who won. The loser gets `count: 0` and
 * moves on. A claim carries a timestamp, and a `RUNNING` job whose claim is
 * older than `INGESTION_LEASE_MS` is treated as a crashed worker and may be
 * taken over — otherwise one `kill -9` strands a customer's document forever.
 */

/** @type {Map<string, { next: string|null, run: (ctx: object) => Promise<object|void> }>} */
const stages = new Map();

/**
 * Register the handler for one pipeline stage.
 *
 * @param {string} stage      the `DataSourceStatus` this handler performs
 * @param {object} definition
 * @param {string|null} definition.next  the stage that follows, or null to finish
 * @param {(ctx: {job: object, dataSource: object}) => Promise<object|void>} definition.run
 *        returns fields to merge onto the DataSource
 */
export function registerStage(stage, { next, run }) {
  if (stages.has(stage)) throw new Error(`Ingestion stage "${stage}" is already registered`);
  stages.set(stage, { next, run });
}

/** Which stages are installed, for diagnostics and for tests. */
export function registeredStages() {
  return [...stages.keys()];
}

/** What each terminal status means to the customer, in their words. */
const STAGE_WAITING_MESSAGE = {
  PARSING: 'Scanned and safe. Text extraction is not enabled on this deployment yet.',
  CHUNKING: 'Parsed. Splitting into passages is not enabled on this deployment yet.',
  EMBEDDING: 'Split into passages. Indexing is not enabled on this deployment yet.',
  INDEXED: null,
};

// =============================================================================
//  Queueing
// =============================================================================

/**
 * Put a data source into the pipeline.
 *
 * The row is written before the doorbell is rung, always. A dispatch that fails
 * costs a minute of latency; a doorbell rung for a row that does not exist
 * costs the file.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.dataSourceId
 * @param {object} [params.metadata]
 */
export async function queueIngestion({ tenantId, agentId, dataSourceId, metadata = {} }) {
  const job = await runAsSystem('queue an ingestion job', async () => {
    /*
     * One live job per data source.
     *
     * Two workers scanning and indexing the same file produce duplicate
     * chunks, and duplicate chunks are invisible until the agent starts
     * quoting the same paragraph twice in one answer.
     */
    const existing = await prisma.ingestionJob.findFirst({
      where: { dataSourceId, status: { in: ['QUEUED', 'RUNNING'] } },
    });
    if (existing) return existing;

    return prisma.ingestionJob.create({
      data: {
        tenantId,
        agentId,
        dataSourceId,
        status: 'QUEUED',
        stage: 'UPLOADED',
        nextRunAt: new Date(),
        metadata,
      },
    });
  });

  await enqueueIngestion(job.id);
  return job;
}

/**
 * Re-queue a job that failed, at the customer's request.
 *
 * Resets the attempt counter: a person clicking "try again" is asserting that
 * something changed — they re-uploaded, or the scanner came back — and holding
 * them to the attempts the automatic retries already burned would mean the
 * button does nothing on the third failure.
 *
 * @param {string} tenantId
 * @param {string} jobId
 */
export async function retryIngestion(tenantId, jobId) {
  const job = await prisma.ingestionJob.findFirst({ where: { id: jobId, tenantId } });
  if (!job) throw new NotFoundError('Ingestion job');

  const updated = await runAsSystem('retry an ingestion job', () =>
    prisma.ingestionJob.update({
      where: { id: job.id },
      data: {
        status: 'QUEUED',
        attempt: 0,
        error: null,
        claimedAt: null,
        claimedBy: null,
        finishedAt: null,
        nextRunAt: new Date(),
      },
    }),
  );

  await setDataSourceStatus(job.dataSourceId, job.stage, 'Queued again.');
  await enqueueIngestion(updated.id);
  return updated;
}

// =============================================================================
//  Running
// =============================================================================

/**
 * Claim and run one job. Safe to call concurrently for the same id — only one
 * caller wins the claim, and the rest return without doing anything.
 *
 * @param {string} jobId
 */
export async function runIngestionJob(jobId) {
  const workerId = `${process.pid}:${randomUUID().slice(0, 8)}`;
  const staleBefore = new Date(Date.now() - env.INGESTION_LEASE_MS);

  const claimed = await runAsSystem('claim an ingestion job', () =>
    prisma.ingestionJob.updateMany({
      where: {
        id: jobId,
        OR: [
          { status: 'QUEUED' },
          { status: 'FAILED' },
          // A worker that died mid-job. Its claim has expired, so the work is
          // ours to redo — the stages are written to tolerate being rerun.
          { status: 'RUNNING', claimedAt: { lt: staleBefore } },
        ],
      },
      data: { status: 'RUNNING', claimedAt: new Date(), claimedBy: workerId, startedAt: new Date() },
    }),
  );

  if (claimed.count === 0) return { claimed: false };

  const job = await runAsSystem('load a claimed job', () =>
    prisma.ingestionJob.findUnique({
      where: { id: jobId },
      // The agent's name travels with the job because the notification
      // templates render it, and a job that has already failed is a bad moment
      // to discover a second query is needed.
      include: { dataSource: true, agent: { select: { id: true, name: true } } },
    }),
  );

  // Claimed a job whose data source has since been deleted. Nothing to do, and
  // leaving it RUNNING would make it look stuck.
  if (!job?.dataSource || job.dataSource.deletedAt) {
    await finish(jobId, { status: 'CANCELLED', error: 'The data source was removed.' });
    return { claimed: true, outcome: 'cancelled' };
  }

  const startedAt = Date.now();

  try {
    // Embeddings, vision and transcription calls inside the stages are this
    // tenant's cost, though the job runs outside any request (Phase 29).
    const reached = await withMetering(
      {
        tenantId: job.tenantId,
        agentId: job.agentId,
        feature: 'TRAINING',
        actorType: 'SYSTEM',
        resourceType: 'data_source',
        resourceId: job.dataSourceId,
      },
      () => walkStages(job),
    );

    await finish(jobId, {
      status: 'SUCCEEDED',
      stage: reached.stage,
      durationMs: Date.now() - startedAt,
    });

    /*
     * Only at the end of the whole pipeline, not at the end of this run.
     *
     * In Phase 13 the walk stops at PARSING, and telling a customer their agent
     * "finished training" when nothing has been indexed would be false. The
     * emit is wired now so the phase that registers the last stage gets it
     * without having to remember.
     */
    if (reached.stage === 'INDEXED') {
      await recordUsage({
        tenantId: job.tenantId,
        agentId: job.agentId,
        metric: 'DOCUMENTS_INGESTED',
        quantity: 1,
        unit: 'documents',
        feature: 'TRAINING',
        actorType: 'SYSTEM',
        resourceType: 'data_source',
        resourceId: job.dataSourceId,
        // A job reaches INDEXED once; a retry of the same job must not count twice.
        idempotencyKey: `ingested:${job.id}`,
        meta: { dataSourceId: job.dataSourceId, type: job.dataSource.type },
      });

      // Phase 48.2: what learning left behind — text and search index, measured.
      await trackLearned({
        id: job.dataSourceId,
        tenantId: job.tenantId,
        agentId: job.agentId,
        type: job.dataSource.type,
        name: job.dataSource.name,
      });

      await emitEvent(
        'agent.training_completed',
        {
          agentId: job.agentId,
          agentName: job.agent?.name ?? 'Your agent',
          dataSourceId: job.dataSourceId,
          sourceCount: 1,
        },
        { tenantId: job.tenantId },
      ).catch((err) => log.error({ err }, 'Could not emit agent.training_completed'));
    }

    return { claimed: true, outcome: 'succeeded', stage: reached.stage };
  } catch (error) {
    return { claimed: true, outcome: await recordFailure(job, error, Date.now() - startedAt) };
  }
}

/**
 * Walk from the job's current stage as far as there are handlers.
 *
 * Each stage's result is merged onto the DataSource *before* the next begins,
 * so a crash between two stages leaves the work of the first one recorded.
 */
async function walkStages(job) {
  /*
   * The whole walk is carried in one object rather than in two loop variables.
   *
   * Reassigning a variable after an `await` that was read before it is the
   * shape of a real race when the variable is shared, and a linter cannot tell
   * that these are function-locals. Threading the state through explicitly is
   * both provably safe and easier to follow than the suppression would be.
   */
  let position = {
    stage: stages.has(job.stage) ? job.stage : nextRegisteredAfter(job.stage),
    dataSource: job.dataSource,
  };

  while (position.stage && stages.has(position.stage)) {
    position = await runOneStage(job, position);
  }

  /*
   * Out of handlers. Say so on the row rather than leaving the customer
   * watching a status that will never change on its own.
   *
   * `hasOwn`, not `??`: `INDEXED` maps to `null` on purpose — it is the end of
   * the pipeline, not a stage waiting for somebody to build it — and `null ??
   * fallback` would put "Waiting for the next stage" on every finished
   * document. The distinction is between "no message needed" and "a stage
   * nobody has registered".
   */
  const finalStage = position.stage ?? 'INDEXED';
  const message = Object.hasOwn(STAGE_WAITING_MESSAGE, finalStage)
    ? STAGE_WAITING_MESSAGE[finalStage]
    : 'Waiting for the next stage.';

  await setDataSourceStatus(position.dataSource.id, finalStage, message);

  return { stage: finalStage, dataSource: position.dataSource };
}

/** One stage: announce it, run it, record what it produced, name the next. */
async function runOneStage(job, { stage, dataSource }) {
  const definition = stages.get(stage);

  await setDataSourceStatus(dataSource.id, stage, null);
  await runAsSystem('mark job stage', () =>
    prisma.ingestionJob.update({
      where: { id: job.id },
      data: { stage, progress: 0, progressNote: null },
    }),
  );

  const patch = (await definition.run({ job, dataSource, reportProgress: progressReporter(job.id) })) ?? {};

  const updated = await runAsSystem('apply stage result', () =>
    prisma.dataSource.update({ where: { id: dataSource.id }, data: patch }),
  );

  return { stage: definition.next, dataSource: updated };
}

/**
 * A `(percent, note)` callback a long stage can call freely (module 15.07).
 *
 * ## Why a stage needs this at all
 *
 * Transcribing a forty-minute recording is one stage that takes twenty
 * minutes. Without a number, the customer's screen cannot tell "working" from
 * "stuck", and neither can whoever they ask about it.
 *
 * ## Why it throttles, and why fire-and-forget
 *
 * A parser reporting every frame of a video would otherwise be a database
 * write per frame. Writes are skipped unless the percentage actually moved and
 * a second has passed.
 *
 * The write is not awaited and its failure is swallowed. Progress is a
 * courtesy; a database hiccup while reporting it must never fail the
 * transcription that was going fine.
 */
function progressReporter(jobId) {
  let lastPercent = -1;
  let lastAt = 0;

  return (percent, note) => {
    const value = Math.min(100, Math.max(0, Math.round(Number(percent) || 0)));
    const now = Date.now();

    if (value === lastPercent || (now - lastAt < 1_000 && value < 100)) return;

    lastPercent = value;
    lastAt = now;

    void runAsSystem('report job progress', () =>
      prisma.ingestionJob.update({
        where: { id: jobId },
        data: { progress: value, progressNote: note ?? null },
      }),
    ).catch(() => {});
  };
}

/** The first stage at or after `from` that somebody has registered. */
function nextRegisteredAfter(from) {
  const order = ['UPLOADED', 'SCANNING', 'PARSING', 'CHUNKING', 'EMBEDDING', 'INDEXED'];
  const start = Math.max(0, order.indexOf(from));

  for (let i = start; i < order.length; i += 1) {
    if (stages.has(order[i])) return order[i];
  }
  return null;
}

/**
 * Record a failure and decide whether anybody will try again.
 *
 * `FAILED` and `DEAD` are kept distinct on purpose: "this will be retried" and
 * "nobody is coming" are different facts, and a queue screen that shows them
 * the same way is one where a dead job sits unnoticed for a week.
 */
async function recordFailure(job, error, durationMs) {
  const attempt = job.attempt + 1;
  const exhausted = attempt >= job.maxAttempts;
  const message = error?.message ?? 'The file could not be processed.';

  // Permanent by nature: a file that is infected or corrupt will still be
  // infected or corrupt in four minutes. Retrying it wastes the attempts a
  // genuinely transient failure would need.
  const permanent = error?.permanent === true;
  const dead = exhausted || permanent;

  // 1m, 4m, 9m — quadratic, so a provider outage is not hammered while a
  // transient blip still clears quickly.
  const backoffMs = attempt * attempt * 60_000;

  await runAsSystem('record an ingestion failure', () =>
    prisma.ingestionJob.update({
      where: { id: job.id },
      data: {
        status: dead ? 'DEAD' : 'FAILED',
        attempt,
        error: message.slice(0, 1000),
        durationMs,
        claimedAt: null,
        claimedBy: null,
        finishedAt: dead ? new Date() : null,
        nextRunAt: dead ? null : new Date(Date.now() + backoffMs),
      },
    }),
  );

  await setDataSourceStatus(
    job.dataSourceId,
    dead ? 'FAILED' : job.stage,
    dead ? message : `${message} Trying again shortly.`,
  );

  log.warn({ jobId: job.id, attempt, dead, err: error }, 'Ingestion job failed');

  if (dead) {
    // Only when nobody is coming. Telling a customer about a failure that
    // resolves itself two minutes later is how notifications get muted.
    await emitEvent(
      'agent.training_failed',
      {
        dataSourceId: job.dataSourceId,
        agentId: job.agentId,
        agentName: job.agent?.name ?? 'Your agent',
        sourceName: job.dataSource?.name ?? 'A document',
        stage: job.stage,
        reason: message,
      },
      { tenantId: job.tenantId },
    ).catch((err) => log.error({ err }, 'Could not emit agent.training_failed'));
  }

  return dead ? 'dead' : 'failed';
}

async function finish(jobId, data) {
  await runAsSystem('finish an ingestion job', () =>
    prisma.ingestionJob.update({
      where: { id: jobId },
      data: {
        ...data,
        finishedAt: new Date(),
        claimedAt: null,
        claimedBy: null,
        nextRunAt: null,
        /*
         * Progress is reported per stage and reset when the next one starts,
         * so a job that has finished its last stage would otherwise read `0`
         * — which on a customer's screen is indistinguishable from a job that
         * has not started. Written here, where it is awaited, rather than left
         * to the best-effort reporter.
         */
        progress: 100,
        progressNote: null,
      },
    }),
  );
}

/**
 * The DataSource row is what the customer's screen reads, so it is updated at
 * every transition rather than only at the end.
 */
async function setDataSourceStatus(dataSourceId, status, statusMessage) {
  await runAsSystem('update data source status', () =>
    prisma.dataSource.update({
      where: { id: dataSourceId },
      data: { status, statusMessage: statusMessage ?? null },
    }),
  );
}

// =============================================================================
//  The sweep — how jobs run without Redis, and how stuck ones recover with it
// =============================================================================

/**
 * Find work that nobody picked up and run it.
 *
 * This is the *only* path when there is no Redis. With Redis it is still worth
 * running: it recovers jobs whose dispatch failed, jobs whose worker died
 * holding a lease, and jobs whose backoff has expired.
 *
 * @param {object} [options]
 * @param {number} [options.limit]
 */
export async function runIngestionSweep({ limit = 20 } = {}) {
  const now = new Date();
  const staleBefore = new Date(Date.now() - env.INGESTION_LEASE_MS);

  const due = await runAsSystem('find due ingestion jobs', () =>
    prisma.ingestionJob.findMany({
      where: {
        OR: [
          { status: 'QUEUED', nextRunAt: { lte: now } },
          { status: 'FAILED', nextRunAt: { lte: now } },
          { status: 'RUNNING', claimedAt: { lt: staleBefore } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    }),
  );

  const results = { examined: due.length, succeeded: 0, failed: 0, skipped: 0 };

  // Sequential on purpose. Concurrency is BullMQ's job when it is present; a
  // sweep that fans out has no way to bound how much it is doing at once.
  for (const { id } of due) {
    const outcome = await runIngestionJob(id).catch((error) => {
      log.error({ err: error, jobId: id }, 'An ingestion job threw outside its own error handling');
      return { claimed: true, outcome: 'failed' };
    });

    if (!outcome.claimed) results.skipped += 1;
    else if (outcome.outcome === 'succeeded') results.succeeded += 1;
    else results.failed += 1;
  }

  return results;
}

// =============================================================================
//  Reading — what the queue screen shows (module 13.09)
// =============================================================================

/**
 * @param {string} tenantId
 * @param {object} [filters]
 * @param {string} [filters.agentId]
 * @param {string} [filters.status]
 * @param {number} [filters.limit]
 */
export async function listIngestionJobs(tenantId, { agentId, status, limit = 50 } = {}) {
  const jobs = await prisma.ingestionJob.findMany({
    where: {
      tenantId,
      ...(agentId ? { agentId } : {}),
      ...(status ? { status } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: {
      dataSource: {
        select: { id: true, name: true, type: true, status: true, sizeBytes: true, statusMessage: true },
      },
    },
  });

  return jobs.map(shapeJob);
}

/** Counts for the queue header, in one query rather than six. */
export async function ingestionSummary(tenantId) {
  const rows = await prisma.ingestionJob.groupBy({
    by: ['status'],
    where: { tenantId },
    _count: { _all: true },
  });

  const counts = Object.fromEntries(rows.map((row) => [row.status, row._count._all]));

  return {
    queued: counts.QUEUED ?? 0,
    running: counts.RUNNING ?? 0,
    succeeded: counts.SUCCEEDED ?? 0,
    failed: counts.FAILED ?? 0,
    dead: counts.DEAD ?? 0,
    cancelled: counts.CANCELLED ?? 0,
    /** Anything a person might still be waiting on. */
    active: (counts.QUEUED ?? 0) + (counts.RUNNING ?? 0) + (counts.FAILED ?? 0),
  };
}

function shapeJob(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    attempt: job.attempt,
    maxAttempts: job.maxAttempts,
    progress: job.progress,
    progressNote: job.progressNote,
    /** So the UI can say "trying again in a moment" without doing the sums. */
    willRetry: job.status === 'FAILED' && job.attempt < job.maxAttempts,
    nextRunAt: job.nextRunAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs: job.durationMs,
    error: job.error,
    createdAt: job.createdAt,
    dataSource: job.dataSource,
  };
}

// =============================================================================
//  Phase 13's own stage: scanning
// =============================================================================

function registerBuiltInStages() {
  registerStage('SCANNING', {
    next: 'PARSING',
    async run({ dataSource }) {
      /*
       * A website and a pasted snippet have no stored file to scan.
       *
       * The scanner exists because a customer uploads a file, we keep it, and
       * their colleagues download it again later — so an infected upload is one
       * we handed back. Crawled markup is never stored as a file and never
       * handed back; it is read for its text and discarded. Running the scanner
       * over it would mean inventing bytes to scan.
       */
      if (!dataSource.storagePublicId && !dataSource.storageUrl) {
        return { statusMessage: null };
      }

      const buffer = await readSource(dataSource);
      const verdict = await scanBuffer(buffer, {
        filename: dataSource.originalFilename ?? dataSource.name,
        mimeType: dataSource.mimeType ?? '',
      });

      if (!verdict.clean) {
        const error = new Error(verdict.detail ?? 'This file did not pass the malware scan.');
        /*
         * An infected file is permanently rejected; an unavailable scanner is
         * not. Both arrive here as "not clean", and treating them the same
         * would either retry malware three times or give up on a file the
         * moment clamd restarts.
         */
        error.permanent = verdict.engine !== 'clamav' || verdict.signature !== null;
        throw error;
      }

      log.debug({ dataSourceId: dataSource.id, engine: verdict.engine }, 'Scan clean');

      return {
        metadata: {
          ...(dataSource.metadata ?? {}),
          scan: { engine: verdict.engine, scannedAt: new Date().toISOString() },
        },
      };
    },
  });
}

/** Fetch the stored bytes, whichever driver holds them. */
async function readSource(dataSource) {
  if (!dataSource.storageUrl && !dataSource.storagePublicId) {
    const error = new Error('This file has no stored content.');
    error.permanent = true;
    throw error;
  }

  // Cloudinary uploads land straight from the browser, so the URL is the only
  // handle this process has; local-driver files are addressed by key.
  if (dataSource.storageProvider === 'cloudinary' && dataSource.storageUrl) {
    const response = await fetch(dataSource.storageUrl, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Could not download the stored file (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }

  return storage().get(dataSource.storagePublicId);
}

registerBuiltInStages();
setIngestionHandler(runIngestionJob);
