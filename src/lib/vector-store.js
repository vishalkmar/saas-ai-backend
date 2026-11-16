import { Prisma } from '@prisma/client';

import { env } from '../config/env.js';
import { createLogger } from './logger.js';
import { prisma } from './prisma.js';
import { runAsSystem } from './tenant-scope.js';

const log = createLogger('vector-store');

/**
 * The vector index, behind one interface (modules 17.01, 17.05, 17.07).
 *
 * pgvector inside the application's own database, because keeping the vectors
 * next to the rows that describe them means a namespace filter is a `WHERE`
 * clause rather than a second system that has to be kept in sync — and "the
 * vector store and the database disagree about which chunks exist" is a class
 * of bug that simply does not arise here.
 *
 * Everything is raw SQL. Prisma has no `vector` type, so this file is the only
 * place that knows the column exists; the rest of the codebase sees
 * `upsert` / `search` / `remove`.
 *
 * ## Two things must match exactly or the index is silently unused
 *
 * 1. **The ORDER BY expression matches the index expression.** The index is on
 *    `(embedding::halfvec(2048)) halfvec_cosine_ops`, so the query must order
 *    by exactly that cast against a `halfvec` parameter. Order by the plain
 *    `vector` and Postgres will still return correct results — by scanning
 *    every row, which is a hundred times slower and shows up as "search got
 *    slow" months later.
 * 2. **The operator matches the opclass.** `<=>` is cosine, `<->` is L2.
 *    Mixing them is not an error; it is a differently-ordered result set.
 *
 * ## Filtered search needs iterative scan
 *
 * Every query here is scoped to one namespace. HNSW returns its nearest
 * candidates *before* the filter is applied, so a tenant whose chunks are a
 * small fraction of the table can have all forty candidates discarded and get
 * nothing back. `hnsw.iterative_scan` makes the index keep going until it has
 * enough surviving rows.
 */

/** The distance operator, paired with its opclass. Cosine, throughout. */
const DISTANCE = '<=>';

/** Postgres wants a vector literal as a bracketed list. */
function toVectorLiteral(values) {
  return `[${values.join(',')}]`;
}

/**
 * Store vectors for a set of chunks, under one version.
 *
 * Idempotent per `(chunkId, version)`: re-running a partly-completed embedding
 * job overwrites what it already wrote rather than failing on a duplicate key.
 *
 * @param {Array<{ chunkId: string, embedding: number[] }>} rows
 * @param {{ version: number, model: string }} options
 */
export async function upsertVectors(rows, { version, model }) {
  if (rows.length === 0) return 0;

  return runAsSystem('store chunk vectors', async () => {
    let written = 0;

    /*
     * Inserted in batches rather than one statement per row, and rather than
     * one statement for all of them: 2048 floats is ~25KB of SQL text per row,
     * so a thousand rows in one statement is a 25MB query string that the
     * parser has to hold in memory.
     */
    for (let start = 0; start < rows.length; start += 100) {
      const batch = rows.slice(start, start + 100);

      const values = batch.map(
        (row) =>
          Prisma.sql`(${row.chunkId}::uuid, ${version}, ${model}, ${row.embedding.length}, ${toVectorLiteral(row.embedding)}::vector)`,
      );

      await prisma.$executeRaw`
        INSERT INTO chunk_embeddings (chunk_id, version, model, dimensions, embedding)
        VALUES ${Prisma.join(values)}
        ON CONFLICT (chunk_id, version)
        DO UPDATE SET embedding = EXCLUDED.embedding, model = EXCLUDED.model,
                      dimensions = EXCLUDED.dimensions, created_at = NOW()
      `;

      written += batch.length;
    }

    return written;
  });
}

/**
 * Nearest passages to a query vector, within one namespace.
 *
 * @param {object} params
 * @param {number[]} params.embedding
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {number} params.version
 * @param {number} [params.limit]
 * @param {number} [params.minScore]     cosine similarity, 0–1
 * @param {string[]} [params.dataSourceIds]  narrow to particular documents
 * @returns {Promise<Array<object>>}
 */
export async function searchVectors({
  embedding,
  tenantId,
  agentId,
  version,
  limit = env.RAG_TOP_K,
  minScore = env.RAG_MIN_SCORE,
  dataSourceIds,
}) {
  const literal = toVectorLiteral(embedding);
  const sourceFilter = dataSourceIds?.length
    ? Prisma.sql`AND c.data_source_id = ANY(${dataSourceIds}::uuid[])`
    : Prisma.empty;

  return runAsSystem('search chunk vectors', async () => {
    /*
     * Two statements in one batched transaction, not an interactive one.
     *
     * The settings must be transaction-local: a pooled connection carrying a
     * raised `ef_search` into unrelated queries is a slow, invisible tax on
     * everything else. `set_config(..., true)` is `SET LOCAL` in function form,
     * so both fit in a single statement — and the array form of `$transaction`
     * sends the batch in one round trip.
     *
     * That matters where the database is not next door. Measured: the wrapper
     * costs ~7ms against a local Postgres and ~500ms against one on another
     * continent, entirely in round trips.
     */
    const [, rows] = await prisma.$transaction([
      prisma.$queryRaw`
        SELECT
          set_config('hnsw.ef_search', ${String(env.RAG_EF_SEARCH)}, true),
          -- Without this, a namespace holding a small share of the table can
          -- have every candidate filtered away and return nothing at all.
          set_config('hnsw.iterative_scan', 'relaxed_order', true)
      `,
      prisma.$queryRaw`
        SELECT
          c.id,
          c.content,
          c.page,
          c.section,
          c.token_count      AS "tokenCount",
          c.chunk_index      AS "chunkIndex",
          c.data_source_id   AS "dataSourceId",
          c.metadata,
          d.name             AS "sourceName",
          d.type             AS "sourceType",
          d.source_url       AS "sourceUrl",
          1 - (e.embedding::halfvec(2048) ${Prisma.raw(DISTANCE)} ${literal}::halfvec(2048)) AS score
        FROM chunk_embeddings e
        JOIN knowledge_chunks c ON c.id = e.chunk_id
        JOIN data_sources d     ON d.id = c.data_source_id
        WHERE e.version = ${version}
          AND c.tenant_id = ${tenantId}::uuid
          AND c.agent_id = ${agentId}::uuid
          AND d.deleted_at IS NULL
          ${sourceFilter}
        ORDER BY e.embedding::halfvec(2048) ${Prisma.raw(DISTANCE)} ${literal}::halfvec(2048)
        LIMIT ${limit}
      `,
    ]);

    /*
     * The score threshold is applied here, not in the WHERE clause (Phase 32).
     *
     * Same result: rows arrive nearest-first, so the ones at or above the
     * threshold are always a prefix of them, and cutting after LIMIT keeps
     * exactly what cutting before it would. Not the same cost. In SQL the
     * distance sat in a filter the planner was free to put on the inner side
     * of a nested loop — and with stale statistics (a workspace that has just
     * ingested a few hundred chunks) it did, recomputing a 2048-dimension
     * distance for every embedding once per chunk: 306 ms a query instead of
     * 5, and the database's CPU gone under fifteen concurrent chats. Found by
     * the chat load test; see docs/load-testing.md.
     */
    return rows.filter((row) => row.score >= minScore);
  });
}

/**
 * The keyword half of hybrid search (module 17.06).
 *
 * Vector search finds passages that *mean* the same thing and is poor at exact
 * tokens: a part number, an error code, a person's surname. Those are precisely
 * what people paste into a search box, and full-text search finds them.
 *
 * @param {object} params
 * @returns {Promise<Array<object>>}
 */
export async function searchKeywords({
  query,
  tenantId,
  agentId,
  limit = env.RAG_CANDIDATES,
  dataSourceIds,
}) {
  const sourceFilter = dataSourceIds?.length
    ? Prisma.sql`AND c.data_source_id = ANY(${dataSourceIds}::uuid[])`
    : Prisma.empty;

  return runAsSystem(
    'search chunk keywords',
    () =>
      prisma.$queryRaw`
      SELECT
        c.id,
        c.content,
        c.page,
        c.section,
        c.token_count    AS "tokenCount",
        c.chunk_index    AS "chunkIndex",
        c.data_source_id AS "dataSourceId",
        c.metadata,
        d.name           AS "sourceName",
        d.type           AS "sourceType",
        d.source_url     AS "sourceUrl",
        ts_rank_cd(to_tsvector('english', c.content), websearch_to_tsquery('english', ${query})) AS score
      FROM knowledge_chunks c
      JOIN data_sources d ON d.id = c.data_source_id
      WHERE c.tenant_id = ${tenantId}::uuid
        AND c.agent_id = ${agentId}::uuid
        AND d.deleted_at IS NULL
        ${sourceFilter}
        AND to_tsvector('english', c.content) @@ websearch_to_tsquery('english', ${query})
      ORDER BY score DESC
      LIMIT ${limit}
    `,
  );
}

/**
 * Remove vectors (module 17.07).
 *
 * A `chunk_embeddings` row cascades from its chunk, so deleting a data source's
 * chunks removes its vectors already. This exists for the case the cascade does
 * not cover: dropping one *version* after a re-embedding has gone live.
 *
 * @param {{ chunkIds?: string[], version?: number, dataSourceId?: string }} where
 */
export async function removeVectors({ chunkIds, version, dataSourceId }) {
  return runAsSystem('remove chunk vectors', async () => {
    if (dataSourceId) {
      return prisma.$executeRaw`
        DELETE FROM chunk_embeddings
        WHERE chunk_id IN (SELECT id FROM knowledge_chunks WHERE data_source_id = ${dataSourceId}::uuid)
          ${version === undefined ? Prisma.empty : Prisma.sql`AND version = ${version}`}
      `;
    }

    if (chunkIds?.length) {
      return prisma.$executeRaw`
        DELETE FROM chunk_embeddings
        WHERE chunk_id = ANY(${chunkIds}::uuid[])
          ${version === undefined ? Prisma.empty : Prisma.sql`AND version = ${version}`}
      `;
    }

    if (version !== undefined) {
      return prisma.$executeRaw`DELETE FROM chunk_embeddings WHERE version = ${version}`;
    }

    // Refused rather than treated as "everything". A delete with no condition
    // is never what anybody meant.
    throw new Error('removeVectors needs at least one of chunkIds, dataSourceId or version');
  });
}

/**
 * How much of an agent is embedded, and under which versions.
 *
 * The honest answer to "is my agent ready?", and what a re-embedding run reads
 * to decide what is left to do.
 *
 * @param {string} tenantId
 * @param {string} agentId
 */
export async function embeddingCoverage(tenantId, agentId) {
  const rows = await runAsSystem(
    'read embedding coverage',
    () =>
      prisma.$queryRaw`
      SELECT
        COALESCE(e.version, 0)                 AS version,
        COUNT(*)::int                          AS "chunkCount",
        COUNT(DISTINCT c.data_source_id)::int  AS "sourceCount",
        MIN(e.model)                           AS model
      FROM knowledge_chunks c
      LEFT JOIN chunk_embeddings e ON e.chunk_id = c.id
      JOIN data_sources d ON d.id = c.data_source_id
      WHERE c.tenant_id = ${tenantId}::uuid
        AND c.agent_id = ${agentId}::uuid
        AND d.deleted_at IS NULL
      GROUP BY COALESCE(e.version, 0)
      ORDER BY version
    `,
  );

  // Version 0 is the LEFT JOIN's way of saying "no vector at all".
  return rows.map((row) => ({
    version: Number(row.version),
    embedded: Number(row.version) > 0,
    chunkCount: row.chunkCount,
    sourceCount: row.sourceCount,
    model: row.model,
  }));
}

/** Chunks with no vector under a given version — the work a run has left. */
export async function chunksMissingVectors({ tenantId, agentId, version, limit = 500 }) {
  return runAsSystem(
    'find unembedded chunks',
    () =>
      prisma.$queryRaw`
      SELECT c.id, c.content
      FROM knowledge_chunks c
      JOIN data_sources d ON d.id = c.data_source_id
      LEFT JOIN chunk_embeddings e ON e.chunk_id = c.id AND e.version = ${version}
      WHERE c.tenant_id = ${tenantId}::uuid
        AND c.agent_id = ${agentId}::uuid
        AND d.deleted_at IS NULL
        AND e.chunk_id IS NULL
      ORDER BY c.data_source_id, c.chunk_index
      LIMIT ${limit}
    `,
  );
}

/** Sanity check at boot: the column really is the width the config claims. */
export async function assertVectorDimension() {
  const [row] = await runAsSystem(
    'check vector dimension',
    () =>
      prisma.$queryRaw`
      SELECT a.atttypmod AS dim
      FROM pg_attribute a
      JOIN pg_class t ON t.oid = a.attrelid
      WHERE t.relname = 'chunk_embeddings' AND a.attname = 'embedding'
    `,
  );

  const columnDim = Number(row?.dim);
  if (Number.isFinite(columnDim) && columnDim > 0 && columnDim !== env.EMBED_DIM) {
    /*
     * Loud at boot, because the alternative is quiet at runtime: every insert
     * fails with a type error inside a background job, which surfaces as
     * "ingestion is broken" rather than "the configuration and the schema
     * disagree".
     */
    throw new Error(
      `EMBED_DIM is ${env.EMBED_DIM} but chunk_embeddings.embedding is vector(${columnDim}). ` +
        'Changing the embedding model needs a migration and a re-embedding run.',
    );
  }

  log.debug({ dimensions: columnDim }, 'Vector column checked');
  return columnDim;
}
