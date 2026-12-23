import { env } from '../config/env.js';
import { InvalidStateError, NotFoundError } from '../lib/errors.js';
import { embedMany } from '../lib/embeddings.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import {
  chunksMissingVectors,
  embeddingCoverage,
  removeVectors,
  upsertVectors,
} from '../lib/vector-store.js';
import { registerStage } from './ingestion.service.js';
import { monthlyLimitReached, monthlyRoom } from './quota.service.js';

const log = createLogger('embedding');

/**
 * The last stage of ingestion (modules 17.02, 17.04).
 *
 * A document's passages become vectors, stored under the agent's *current*
 * embedding version. After this the pipeline reaches `INDEXED` and the agent
 * can answer from the document.
 *
 * ## Versioning is what makes a model change survivable
 *
 * An embedding model is not forever. This phase began by discovering the
 * configured one had reached end of life three days earlier and was returning
 * 410 — and vectors from two different models are not comparable, so the answer
 * is never "start writing the new ones into the same index".
 *
 * `Agent.embeddingVersion` is the pointer retrieval reads. A migration writes
 * version *n+1* alongside *n*, nothing searches it, and one `UPDATE` makes it
 * live. Half a migration is therefore never half an index — it is a complete
 * old index and an incomplete new one that nobody is looking at.
 */

registerStage('EMBEDDING', {
  next: 'INDEXED',
  async run({ dataSource, reportProgress }) {
    const agent = await runAsSystem('read the agent’s embedding version', () =>
      prisma.agent.findUnique({
        where: { id: dataSource.agentId },
        select: { embeddingVersion: true },
      }),
    );

    const version = agent?.embeddingVersion ?? 1;

    const chunks = await runAsSystem('read chunks to embed', () =>
      prisma.knowledgeChunk.findMany({
        where: { dataSourceId: dataSource.id },
        select: { id: true, content: true },
        orderBy: { chunkIndex: 'asc' },
      }),
    );

    if (chunks.length === 0) {
      // Chunking is the stage before this one, so reaching here with nothing is
      // a real failure rather than an empty success.
      const error = new Error('This file produced no passages to embed.');
      error.permanent = true;
      error.expose = true;
      throw error;
    }

    // Phase 48.5: the month's training volume. Estimated at four characters a
    // token, which is what the meter is close to for these models.
    const room = await monthlyRoom(dataSource.tenantId, 'embedding_tokens_per_period');
    const estimate = chunks.reduce((sum, chunk) => sum + Math.ceil(chunk.content.length / 4), 0);
    if (estimate > room.remaining) throw monthlyLimitReached('embedding_tokens_per_period', room);

    reportProgress?.(5, `Embedding ${chunks.length} passages`);

    const { vectors, model } = await embedMany(
      chunks.map((chunk) => chunk.content),
      {
        // Passages, not queries. The two are embedded differently and mixing
        // them degrades every search against this document.
        inputType: 'passage',
        onProgress: (done, total) =>
          reportProgress?.(5 + Math.round((85 * done) / total), `Embedding passages (${done} of ${total})`),
      },
    );

    reportProgress?.(95, 'Storing the index');

    const written = await upsertVectors(
      chunks.map((chunk, index) => ({ chunkId: chunk.id, embedding: vectors[index] })),
      { version, model },
    );

    log.info(
      { dataSourceId: dataSource.id, chunks: chunks.length, written, version, model },
      'Embedded a document',
    );

    /*
     * Which model produced these vectors is recorded on `chunk_embeddings`,
     * per row, and which version is live is on the agent. Neither belongs on
     * the data source: a document does not have an embedding model, its
     * passages do — and a re-embedding run would leave the document's copy
     * stale while the vectors it describes had moved on.
     */
    return { lastIngestedAt: new Date(), statusMessage: null };
  },
});

// =============================================================================
//  Re-embedding (module 17.04)
// =============================================================================

/**
 * Embed everything an agent has, under a new version, then make it live.
 *
 * Used when the model changes. Deliberately **not** part of the ingestion
 * pipeline: it is an operation over an entire agent that takes as long as it
 * takes, and it must be resumable — a run that dies half way should continue
 * from where it stopped rather than starting again.
 *
 * @param {string} tenantId
 * @param {string} agentId
 * @param {{ batchSize?: number, activate?: boolean, onProgress?: Function }} [options]
 */
export async function reembedAgent(tenantId, agentId, { batchSize = 500, activate = true, onProgress } = {}) {
  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null } });
  if (!agent) throw new NotFoundError('Agent');

  const targetVersion = agent.embeddingVersion + 1;

  let embedded = 0;
  let model = null;

  /*
   * Resumable by construction: each pass asks for chunks that have no vector
   * *at this version* and stops when there are none. A crashed run leaves the
   * work it finished in place, and the next run picks up the remainder.
   */
  for (;;) {
    const pending = await chunksMissingVectors({
      tenantId,
      agentId,
      version: targetVersion,
      limit: batchSize,
    });
    if (pending.length === 0) break;

    const result = await embedMany(
      pending.map((chunk) => chunk.content),
      { inputType: 'passage' },
    );
    model = result.model;

    await upsertVectors(
      pending.map((chunk, index) => ({ chunkId: chunk.id, embedding: result.vectors[index] })),
      { version: targetVersion, model: result.model },
    );

    embedded += pending.length;
    onProgress?.(embedded);
    log.info({ agentId, targetVersion, embedded }, 'Re-embedding progress');
  }

  if (embedded === 0 && !activate) {
    return { version: targetVersion, embedded: 0, activated: false };
  }

  if (activate) {
    /*
     * One statement. Until it runs, retrieval reads the old version and is
     * entirely correct; after it runs, it reads the new one and is entirely
     * correct. There is no moment in between.
     */
    await runAsSystem('activate a new embedding version', () =>
      prisma.agent.update({ where: { id: agentId }, data: { embeddingVersion: targetVersion } }),
    );

    log.info(
      { agentId, from: agent.embeddingVersion, to: targetVersion, model },
      'Embedding version activated',
    );
  }

  return { version: targetVersion, embedded, activated: activate, model };
}

/**
 * Drop an old version once the new one is live.
 *
 * Separate from activation on purpose: keeping the previous version costs
 * storage and buys the ability to roll back by flipping the pointer again,
 * which is worth having until somebody has checked that answers are still good.
 *
 * @param {string} tenantId
 * @param {string} agentId
 * @param {number} version
 */
export async function discardEmbeddingVersion(tenantId, agentId, version) {
  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null } });
  if (!agent) throw new NotFoundError('Agent');

  if (version === agent.embeddingVersion) {
    throw new InvalidStateError(
      'That is the version being searched. Activate another one before discarding it.',
    );
  }

  const chunkIds = await runAsSystem('list chunks for a version', () =>
    prisma.knowledgeChunk.findMany({ where: { tenantId, agentId }, select: { id: true } }),
  );

  const removed = await removeVectors({ chunkIds: chunkIds.map((chunk) => chunk.id), version });
  return { version, removed };
}

/**
 * What an agent's index looks like: which versions exist, and what is live.
 *
 * The answer to "is my agent ready?" — a document that is chunked but not
 * embedded is invisible to retrieval, and nothing else on the screen says so.
 *
 * @param {string} tenantId
 * @param {string} agentId
 */
export async function indexStatus(tenantId, agentId) {
  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null } });
  if (!agent) throw new NotFoundError('Agent');

  const coverage = await embeddingCoverage(tenantId, agentId);
  const live = coverage.find((row) => row.version === agent.embeddingVersion);
  const missing = coverage.find((row) => !row.embedded);

  return {
    activeVersion: agent.embeddingVersion,
    model: live?.model ?? env.EMBED_MODEL,
    dimensions: env.EMBED_DIM,
    searchable: live?.chunkCount ?? 0,
    // Chunked but not embedded: real content the agent cannot find.
    awaiting: missing?.chunkCount ?? 0,
    versions: coverage.filter((row) => row.embedded),
  };
}
