import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { chunkDocument, cleanDocument, parseDocument } from '../parsers/index.js';
import { registerStage } from './ingestion.service.js';

const log = createLogger('parsing');

/**
 * Phase 14's two stages of the ingestion pipeline.
 *
 * `PARSING` turns the stored file into a `ParsedDocument` and puts it back in
 * storage. `CHUNKING` reads that document and writes `KnowledgeChunk` rows.
 * `EMBEDDING` is Phase 17's, and until it registers, a document finishes at
 * `EMBEDDING` with a message saying what is missing.
 *
 * ## Why the parsed document is stored rather than passed along
 *
 * The two stages could trivially be one function. They are not, because:
 *
 * - **Re-chunking is common; re-parsing is expensive.** Changing the chunk size
 *   for spreadsheets, or fixing a bug in the row renderer, means re-running
 *   every document. Reading a 40MB PDF again to do that is minutes per file.
 * - **Phase 15 needs it.** The transcript review screen (module 15.06) shows a
 *   customer what we extracted before it is committed. That needs the extracted
 *   text to exist somewhere it can be read and edited.
 * - **A crash between the two loses nothing.** The parse is recorded; the retry
 *   resumes at chunking.
 *
 * It goes to object storage rather than a database column because it is the
 * full text of the document — hundreds of kilobytes of text nobody queries by
 * value, sitting in a row that every listing reads.
 */

/** Where a data source's extracted text lives. */
function parsedKey(tenantId, dataSourceId) {
  return `tenants/${tenantId}/parsed/${dataSourceId}.json`;
}

// =============================================================================
//  PARSING
// =============================================================================

registerStage('PARSING', {
  next: 'CHUNKING',
  async run({ dataSource }) {
    const buffer = await readSource(dataSource);

    const parsed = await parseDocument(dataSource.type, buffer, {
      filename: dataSource.originalFilename ?? dataSource.name,
    });

    const cleaned = cleanDocument(parsed);

    await storage().put(
      parsedKey(dataSource.tenantId, dataSource.id),
      Buffer.from(JSON.stringify(cleaned), 'utf8'),
      { contentType: 'application/json' },
    );

    log.info(
      {
        dataSourceId: dataSource.id,
        type: dataSource.type,
        blocks: cleaned.meta.blockCount,
        words: cleaned.meta.wordCount,
        removed: cleaned.meta.removedBlocks ?? 0,
      },
      'Parsed a document',
    );

    /*
     * A document with no words is a failure, not an empty success.
     *
     * Left to continue, it produces zero chunks, reaches INDEXED, and tells the
     * customer their file is ready — when the agent has learned nothing from
     * it. Every parser already raises a ParseError for the cases it can see;
     * this catches the ones it cannot, such as a file whose entire content was
     * removed as running headers.
     */
    if (cleaned.meta.wordCount === 0) {
      const error = new Error('No readable text was found in this file once headers were removed.');
      error.permanent = true;
      throw error;
    }

    return {
      pageCount: cleaned.meta.pageCount ?? dataSource.pageCount ?? null,
      metadata: {
        ...(dataSource.metadata ?? {}),
        parsed: {
          title: cleaned.title,
          blockCount: cleaned.meta.blockCount,
          wordCount: cleaned.meta.wordCount,
          // Kept on the row so the customer's screen can show them without
          // fetching the whole extracted document.
          warnings: cleaned.warnings,
          storageKey: parsedKey(dataSource.tenantId, dataSource.id),
          parsedAt: new Date().toISOString(),
        },
      },
    };
  },
});

// =============================================================================
//  CHUNKING
// =============================================================================

registerStage('CHUNKING', {
  next: 'EMBEDDING',
  async run({ dataSource }) {
    const key = dataSource.metadata?.parsed?.storageKey ?? parsedKey(dataSource.tenantId, dataSource.id);

    let parsed;
    try {
      parsed = JSON.parse((await storage().get(key)).toString('utf8'));
    } catch (cause) {
      // Not permanent: the parse stage succeeded, so this is storage being
      // unavailable rather than a bad file. Re-running redoes the parse.
      const error = new Error('The extracted text could not be read back. This will be retried.');
      error.cause = cause;
      error.permanent = false;
      throw error;
    }

    const chunks = chunkDocument(parsed);

    if (chunks.length === 0) {
      const error = new Error('This file produced no passages to learn from.');
      error.permanent = true;
      throw error;
    }

    const written = await writeChunks(dataSource, chunks);

    log.info(
      { dataSourceId: dataSource.id, chunks: chunks.length, unchanged: chunks.length - written },
      'Chunked a document',
    );

    return {
      chunkCount: chunks.length,
      tokenCount: chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0),
      lastIngestedAt: new Date(),
    };
  },
});

/**
 * Replace this source's chunks with the new set.
 *
 * ## Why the whole set, and why in a transaction
 *
 * Re-ingesting a document that lost a section must not leave the removed
 * section's chunks behind — the agent would keep answering from text that is no
 * longer in the customer's document, which is the worst kind of wrong:
 * confident and traceable to a file that does not say it.
 *
 * Deleting and inserting in one transaction means a concurrent search never
 * sees a document with half its passages. Outside a transaction there is a
 * window where the source exists with nothing in it.
 *
 * @returns {Promise<number>} how many chunks were actually new or changed
 */
async function writeChunks(dataSource, chunks) {
  return runAsSystem('replace a document’s chunks', async () => {
    const existing = await prisma.knowledgeChunk.findMany({
      where: { dataSourceId: dataSource.id },
      select: { chunkIndex: true, contentHash: true },
    });

    const before = new Map(existing.map((row) => [row.chunkIndex, row.contentHash]));
    const changed = chunks.filter((chunk) => before.get(chunk.index) !== chunk.contentHash).length;

    await prisma.$transaction([
      prisma.knowledgeChunk.deleteMany({ where: { dataSourceId: dataSource.id } }),
      prisma.knowledgeChunk.createMany({
        data: chunks.map((chunk) => ({
          tenantId: dataSource.tenantId,
          agentId: dataSource.agentId,
          dataSourceId: dataSource.id,
          chunkIndex: chunk.index,
          content: chunk.content,
          contentHash: chunk.contentHash,
          tokenCount: chunk.tokenCount,
          page: chunk.page,
          section: chunk.section,
          /*
           * The namespace is the retrieval boundary: Phase 17 searches within
           * one, and a query for tenant A must be unable to name tenant B's.
           * Composed from both ids so one agent cannot retrieve another's
           * documents either, which matters for a workspace running a public
           * support bot alongside an internal one.
           */
          namespace: `t_${dataSource.tenantId}:a_${dataSource.agentId}`,
          metadata: chunk.metadata,
        })),
      }),
    ]);

    return changed;
  });
}

/** Fetch the stored bytes, whichever driver holds them. */
async function readSource(dataSource) {
  if (dataSource.storageProvider === 'cloudinary' && dataSource.storageUrl) {
    const response = await fetch(dataSource.storageUrl, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Could not download the stored file (${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  }
  return storage().get(dataSource.storagePublicId);
}

/**
 * Read back what was extracted from a file.
 *
 * Used by the dashboard to show a customer what the agent actually learned,
 * which is the only honest answer to "why did it not know that?".
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 */
export async function getParsedDocument(tenantId, dataSourceId) {
  const dataSource = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null },
  });
  if (!dataSource) return null;

  const key = dataSource.metadata?.parsed?.storageKey;
  if (!key) return null;

  try {
    return JSON.parse((await storage().get(key)).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The passages a document became.
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 * @param {{ limit?: number }} [options]
 */
export async function listChunks(tenantId, dataSourceId, { limit = 100 } = {}) {
  return prisma.knowledgeChunk.findMany({
    where: { tenantId, dataSourceId },
    orderBy: { chunkIndex: 'asc' },
    take: limit,
    select: {
      id: true,
      chunkIndex: true,
      content: true,
      tokenCount: true,
      page: true,
      section: true,
      metadata: true,
    },
  });
}
