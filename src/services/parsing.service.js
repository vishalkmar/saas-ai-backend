import path from 'node:path';

import { env } from '../config/env.js';
import { InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { ffmpegCapability, probeDuration } from '../lib/media/ffmpeg.js';
import { prisma } from '../lib/prisma.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { chunkDocument, cleanDocument, parseDocument, parseHtml } from '../parsers/index.js';
import { exposeMessage } from '../parsers/parse-error.js';
import { recordAudit } from './audit.service.js';
import { readTableDocument } from './knowledge-database.service.js';
import { crawlSite } from './crawl.service.js';
import { registerStage } from './ingestion.service.js';
import { recordUsage } from './usage.service.js';
import { trackObject } from './storage-inventory.service.js';
import { getLimit } from './entitlement.service.js';
import { assertLearningFits, monthlyLimitReached, monthlyRoom } from './quota.service.js';
import { DocumentBuilder } from '../parsers/parsed-document.js';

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

/**
 * What reading a source used (Phase 48.1): web pages fetched, minutes of audio
 * or video transcribed, database rows read. Recorded once the text is safely
 * stored, keyed on the job, so a retried stage cannot count twice; a refresh is
 * a new job and is real work, so it counts again.
 */
/** The extracted text kept for review and re-chunking (Phase 48.2). */
function trackParsedCopy(dataSource, bytes) {
  return trackObject({
    tenantId: dataSource.tenantId,
    agentId: dataSource.agentId,
    category: 'PARSED_COPY',
    contentClass: 'JSON',
    bytes,
    ownerType: 'data_source',
    ownerId: dataSource.id,
    name: dataSource.name,
    storageKey: parsedKey(dataSource.tenantId, dataSource.id),
    createdByType: 'SYSTEM',
  });
}

async function meterParsed(job, dataSource, meta) {
  const base = {
    tenantId: dataSource.tenantId,
    agentId: dataSource.agentId,
    feature: 'TRAINING',
    actorType: 'SYSTEM',
    resourceType: 'data_source',
    resourceId: dataSource.id,
  };
  const key = (metric) => (job?.id ? `parsed:${job.id}:${metric}` : undefined);

  if (dataSource.type === 'WEBPAGE' && meta.pageCount > 0) {
    await recordUsage({ ...base, metric: 'PAGES_CRAWLED', quantity: meta.pageCount, idempotencyKey: key('pages') });
  }
  if ((dataSource.type === 'AUDIO' || dataSource.type === 'VIDEO') && meta.durationSeconds > 0) {
    await recordUsage({
      ...base,
      metric: 'MEDIA_MINUTES',
      quantity: Math.ceil(meta.durationSeconds / 60),
      idempotencyKey: key('media'),
    });
  }
  if (dataSource.type === 'DATABASE_TABLE' && meta.rowsRead > 0) {
    await recordUsage({ ...base, metric: 'DATABASE_ROWS_READ', quantity: meta.rowsRead, idempotencyKey: key('rows') });
  }
}

registerStage('PARSING', {
  next: 'CHUNKING',
  async run({ job, dataSource, reportProgress }) {
    const parsed = await readAndParse(dataSource, reportProgress);

    const cleaned = cleanDocument(parsed);

    const parsedCopy = Buffer.from(JSON.stringify(cleaned), 'utf8');
    await storage().put(parsedKey(dataSource.tenantId, dataSource.id), parsedCopy, {
      contentType: 'application/json',
    });
    await trackParsedCopy(dataSource, parsedCopy.length);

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
      throw exposeMessage(new Error('No readable text was found in this file once headers were removed.'));
    }

    await meterParsed(job, dataSource, cleaned.meta);

    return {
      pageCount: cleaned.meta.pageCount ?? dataSource.pageCount ?? null,
      durationSeconds: cleaned.meta.durationSeconds ?? dataSource.durationSeconds ?? null,
      metadata: {
        ...(dataSource.metadata ?? {}),
        // A database table: how many rows were read, for its status line.
        ...(cleaned.meta.rowsRead !== undefined ? { rowsRead: cleaned.meta.rowsRead } : {}),
        parsed: {
          title: cleaned.title,
          blockCount: cleaned.meta.blockCount,
          wordCount: cleaned.meta.wordCount,
          // Kept on the row so the customer's screen can show them without
          // fetching the whole extracted document.
          warnings: cleaned.warnings,
          storageKey: parsedKey(dataSource.tenantId, dataSource.id),
          parsedAt: new Date().toISOString(),
          /*
           * The page list from a crawl, on the row.
           *
           * The crawl status screen needs to show which pages were read, and
           * fetching the whole extracted document — every word of forty pages —
           * to render a list of forty URLs would be absurd.
           */
          ...(cleaned.meta.pages
            ? {
                pageCount: cleaned.meta.pageCount,
                pages: cleaned.meta.pages,
                skippedCount: cleaned.meta.skippedCount,
              }
            : {}),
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
      throw exposeMessage(new Error('This file produced no passages to learn from.'));
    }

    // Phase 48.5: refuse before writing a passage if storage cannot take it.
    await assertLearningFits(dataSource, chunks);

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

/**
 * Get a `ParsedDocument`, whichever way this source's content arrives.
 *
 * Three shapes, and they are genuinely different rather than variations on
 * reading a file:
 *
 * - **A website** has no stored bytes at all. The content is fetched, over
 *   minutes, from someone else's server — so the crawler *is* the parser.
 * - **Pasted HTML** is text on the row itself, small enough to have no other
 *   home.
 * - **Everything else** is a file in storage.
 *
 * Branching here rather than inside the parser registry keeps that registry
 * honest: it maps a type to a function that reads a buffer, and a crawl is not
 * that.
 */
/**
 * A record as a document: its title, where it lives, its text, then every
 * other field as `name: value`. Fields are what make a product, an order or a
 * listing answerable ("what does the blue one cost?"), so none is dropped.
 */
export function recordToDocument(record, fallbackTitle) {
  const builder = new DocumentBuilder('RECORD');
  const title = String(record.title ?? '').trim() || fallbackTitle || `Record ${record.id ?? ''}`.trim();
  builder.add({ kind: 'heading', level: 1, text: title, ...(record.url ? { url: record.url } : {}) });
  if (record.url) builder.add({ kind: 'paragraph', text: `Link: ${record.url}`, url: record.url });
  for (const paragraph of String(record.content ?? '').split(/\n{2,}/)) {
    if (paragraph.trim()) builder.add({ kind: 'paragraph', text: paragraph, ...(record.url ? { url: record.url } : {}) });
  }
  for (const [name, value] of Object.entries(record.fields ?? {})) {
    if (value === null || value === undefined || value === '') continue;
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    builder.add({ kind: 'list_item', text: `${name}: ${text}`, ...(record.url ? { url: record.url } : {}) });
  }
  if (builder.blocks.length <= 1) builder.warn('This record has a title and nothing else to learn from.');
  return builder.withTitle(title).withMeta({ externalId: record.id ?? null, url: record.url ?? null }).build();
}

async function readAndParse(dataSource, reportProgress) {
  if (dataSource.type === 'WEBPAGE') {
    const settings = dataSource.metadata?.crawl ?? {};

    // Phase 48.5: never read more pages than the month has left.
    const pages = await monthlyRoom(dataSource.tenantId, 'pages_crawled_per_period');
    if (pages.remaining <= 0) throw monthlyLimitReached('pages_crawled_per_period', pages);

    reportProgress?.(5, 'Starting the crawl');
    return crawlSite({
      url: dataSource.sourceUrl,
      depth: Math.min(dataSource.crawlDepth ?? 1, env.CRAWL_MAX_DEPTH),
      maxPages: Math.min(settings.maxPages ?? env.CRAWL_MAX_PAGES, pages.remaining),
      sameHostOnly: settings.sameHostOnly !== false,
      onProgress: reportProgress,
    });
  }

  // 2026-12-22: one table of a connected database, read row by row now.
  if (dataSource.type === 'DATABASE_TABLE') {
    reportProgress?.(5, 'Reading the table');
    return readTableDocument(dataSource, reportProgress);
  }

  // 2026-12-11: a record pushed or synced from the customer's platform.
  if (dataSource.type === 'RECORD') {
    reportProgress?.(20, 'Reading the record');
    return recordToDocument(dataSource.metadata?.record ?? {}, dataSource.name);
  }

  if (dataSource.type === 'HTML_SNIPPET') {
    reportProgress?.(20, 'Reading the markup');
    return parseHtml(dataSource.metadata?.html ?? '', {
      filename: dataSource.name,
      type: 'HTML_SNIPPET',
    });
  }

  reportProgress?.(5, 'Fetching the file');
  const buffer = await readSource(dataSource);

  // Media only: refuse an over-long recording before a provider is paid to
  // transcribe it. See `assertWithinDurationLimit`.
  await assertWithinDurationLimit(dataSource, buffer);

  return parseDocument(dataSource.type, buffer, {
    filename: dataSource.originalFilename ?? dataSource.name,
    mimeType: dataSource.mimeType ?? undefined,
    onProgress: reportProgress,
  });
}

/**
 * Refuse a recording longer than the plan allows (module 15.05).
 *
 * ## Why a duration limit exists on top of a size limit
 *
 * A 50MB file limit lets through about six hours of speech at a modest
 * bitrate. Transcription is billed by the minute, so the size limit is not a
 * cost control at all — one person uploading a day-long conference recording
 * costs more than that customer's monthly subscription.
 *
 * ## Why here and not at upload
 *
 * The duration is not in the bytes the browser reports; it has to be read out
 * of the container, which needs the whole file. Checking it at the start of
 * parsing is the first moment the answer exists, and crucially it is still
 * *before* anything is sent to a provider that charges.
 *
 * A duration we cannot read is not treated as a violation. The file-size limit
 * has already applied, and refusing a file because ffprobe was unhappy would
 * reject working audio for a reason the customer cannot act on.
 */
async function assertWithinDurationLimit(dataSource, buffer) {
  if (dataSource.type !== 'AUDIO' && dataSource.type !== 'VIDEO') return;

  const capability = await ffmpegCapability();
  if (!capability.available) return;

  const extension = path.extname(dataSource.originalFilename ?? dataSource.name ?? '') || '.bin';
  const seconds = await probeDuration(buffer, extension);
  if (!seconds) return;

  const plan = await getLimit(dataSource.tenantId, 'max_media_minutes');
  // The platform ceiling applies even to "unlimited": that was never meant to
  // include a nine-hour file.
  const limitMinutes = plan.unlimited ? env.MAX_MEDIA_MINUTES : Math.min(plan.value, env.MAX_MEDIA_MINUTES);

  if (seconds > limitMinutes * 60) {
    // A long file is still long on the next attempt, and the message names
    // both numbers so the customer knows what to do about it.
    throw exposeMessage(
      new Error(
        `This recording is ${Math.round(seconds / 60)} minutes long. Your plan covers files up to ` +
          `${limitMinutes} minutes. Split it, or upgrade.`,
      ),
    );
  }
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
 * Replace a machine-generated transcript with a corrected one (module 15.06).
 *
 * ## Why editing exists for media and not for documents
 *
 * A PDF's text is what the PDF says. A transcript is a *guess*: a speech model
 * mishears product names, spells people's names phonetically, and turns
 * industry jargon into the nearest common word. Those errors then become the
 * passages the agent answers from, so the agent confidently repeats them — and
 * "our BLOOM filter" becoming "our bloom filter" is the kind of mistake nobody
 * traces back to an upload three weeks earlier.
 *
 * The customer is the only person who knows what was actually said.
 *
 * ## What editing does, and does not, touch
 *
 * The stored parsed document is rewritten and the passages are rebuilt from
 * it. The original file is untouched — it is the evidence, and an edit is a
 * correction to our reading of it, not to what they uploaded. Re-running the
 * pipeline would discard the correction, so the edit is recorded on the row
 * and the parse stage is not re-entered.
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 * @param {string} text        the corrected transcript, as plain paragraphs
 * @param {string} [editedById]
 */
export async function reviseTranscript(tenantId, dataSourceId, text, editedById) {
  const dataSource = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null },
  });
  if (!dataSource) throw new NotFoundError('Data source');

  if (!['AUDIO', 'VIDEO', 'IMAGE'].includes(dataSource.type)) {
    throw new InvalidStateError(
      'Only transcripts and image readings can be edited. A document says what it says.',
    );
  }

  const key = dataSource.metadata?.parsed?.storageKey ?? parsedKey(tenantId, dataSourceId);

  let parsed;
  try {
    parsed = JSON.parse((await storage().get(key)).toString('utf8'));
  } catch {
    throw new NotFoundError('Transcript');
  }

  /*
   * The heading is kept and the body replaced.
   *
   * The title block carries the file's name and is not part of what was
   * transcribed, so an edit that dropped it would quietly lose the one piece
   * of context every passage inherits.
   */
  const heading = parsed.blocks.find((block) => block.kind === 'heading');
  const blocks = [
    ...(heading ? [heading] : []),
    ...String(text)
      .split(/\n{2,}/)
      .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .map((paragraph) => ({ kind: 'paragraph', text: paragraph })),
  ];

  if (blocks.filter((block) => block.kind === 'paragraph').length === 0) {
    throw new InvalidStateError('A transcript cannot be emptied. Delete the file instead.');
  }

  const revised = {
    ...parsed,
    blocks,
    meta: {
      ...parsed.meta,
      blockCount: blocks.length,
      wordCount: blocks.reduce((sum, block) => sum + block.text.trim().split(/\s+/).length, 0),
      // The provenance changes: this is no longer purely machine output, and
      // the review screen should stop telling the customer to check it.
      generated: 'transcript-edited',
      editedAt: new Date().toISOString(),
    },
  };

  const revisedCopy = Buffer.from(JSON.stringify(revised), 'utf8');
  await storage().put(key, revisedCopy, { contentType: 'application/json' });
  await trackParsedCopy(dataSource, revisedCopy.length);

  const chunks = chunkDocument(revised);
  await writeChunks(dataSource, chunks);

  const updated = await runAsSystem('record a revised transcript', () =>
    prisma.dataSource.update({
      where: { id: dataSourceId },
      data: {
        chunkCount: chunks.length,
        tokenCount: chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0),
        lastIngestedAt: new Date(),
        statusMessage: 'Transcript edited. The agent will answer from the corrected text.',
        metadata: {
          ...(dataSource.metadata ?? {}),
          parsed: {
            ...(dataSource.metadata?.parsed ?? {}),
            wordCount: revised.meta.wordCount,
            blockCount: revised.meta.blockCount,
            editedAt: revised.meta.editedAt,
            editedById: editedById ?? null,
          },
        },
      },
    }),
  );

  await recordAudit({
    action: 'data_source.transcript_edited',
    entityType: 'DataSource',
    entityId: dataSourceId,
    tenantId,
    before: { wordCount: parsed.meta.wordCount, chunkCount: dataSource.chunkCount },
    after: { wordCount: revised.meta.wordCount, chunkCount: chunks.length },
  });

  return { chunkCount: chunks.length, wordCount: revised.meta.wordCount, updatedAt: updated.updatedAt };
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
