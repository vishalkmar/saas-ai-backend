import { z } from 'zod';

import { UPLOAD_TYPES } from '../config/upload-types.js';

/**
 * Phase 13 request shapes.
 *
 * `.strict()` everywhere: a body carrying a field this API does not know about
 * is a client that believes something we are not doing, and silently ignoring
 * it is how a customer ends up sure they set a value that was never read.
 */

const uuid = z.string().uuid();

/**
 * Make a filename safe to store and to render.
 *
 * Written as a character-code filter rather than a regex because the whole
 * point is to remove control characters, and a regex that matches them has to
 * contain them — which is unreadable in source and trips every linter that
 * exists for good reason.
 *
 * Path separators go too. The storage key is a generated UUID so nothing here
 * reaches the filesystem, but a name containing `../` is one that will be
 * mishandled the first time somebody writes an export that uses it.
 */
function sanitiseFilename(value) {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0);
    out += code < 0x20 || code === 0x7f || char === '/' || char === '\\' ? '_' : char;
  }
  return out;
}

export const prepareUploadSchema = z
  .object({
    agentId: uuid,
    /*
     * A filename arrives from a file picker, so it can contain anything the
     * filesystem allows — including path separators from a folder drop, and
     * NUL bytes from a hand-made request. It never reaches the filesystem (the
     * storage key is a generated UUID), but it is displayed, so it is bounded
     * and stripped of the characters that break a rendered list.
     */
    filename: z.string().trim().min(1).max(255).transform(sanitiseFilename),
    sizeBytes: z.coerce.number().int().positive(),
    mimeType: z.string().trim().max(255).optional(),
  })
  .strict();

export const completeUploadSchema = z.object({}).strict();

export const dataSourceIdParam = z.object({ id: uuid }).strict();

export const listSourcesQuerySchema = z
  .object({
    agentId: uuid.optional(),
    status: z
      .enum(['UPLOADED', 'SCANNING', 'PARSING', 'CHUNKING', 'EMBEDDING', 'INDEXED', 'FAILED', 'ARCHIVED'])
      .optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();

export const listJobsQuerySchema = z
  .object({
    agentId: uuid.optional(),
    status: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export const jobIdParam = z.object({ id: uuid }).strict();

/**
 * Adding a website as a source (module 16.01).
 *
 * `depth` and `maxPages` are capped again in the service against the platform
 * ceilings, because a schema limit is about what a client may ask for and the
 * ceiling is about what this server will do to somebody else's site.
 */
export const crawlSiteSchema = z
  .object({
    agentId: uuid,
    url: z.string().trim().url().max(2048),
    /** 0 = the one page. */
    depth: z.coerce.number().int().min(0).max(5).default(1),
    maxPages: z.coerce.number().int().min(1).max(1000).optional(),
    /*
     * Off by default. Following links to other domains means crawling someone
     * the customer has no relationship with, from our IP address — which is a
     * decision they should have to make deliberately.
     */
    sameHostOnly: z.boolean().default(true),
    refreshInterval: z.enum(['daily', 'weekly']).nullable().default(null),
  })
  .strict();

/**
 * Pasted markup (module 16.05).
 *
 * The escape hatch for a page behind a login, or one that renders its content
 * with JavaScript this crawler does not run.
 */
export const htmlSnippetSchema = z
  .object({
    agentId: uuid,
    title: z.string().trim().min(1).max(200),
    html: z.string().min(1).max(2_000_000),
  })
  .strict();

/** Changing how often a crawled source is re-read (module 16.04). */
export const refreshScheduleSchema = z
  .object({
    refreshInterval: z.enum(['daily', 'weekly']).nullable(),
  })
  .strict();

/**
 * A corrected transcript (module 15.06).
 *
 * Generous but bounded: an hour of speech is roughly 60,000 characters, and the
 * duration limits above already cap how much audio can be here. The floor stops
 * an accidental empty submit from silently wiping a document's passages —
 * emptying is a delete, and there is a button for that.
 */
export const reviseTranscriptSchema = z
  .object({
    text: z.string().trim().min(10).max(500_000),
  })
  .strict();

/** Exposed so the dashboard's file picker and this validator cannot disagree. */
export const uploadTypeEnum = z.enum(UPLOAD_TYPES.map((entry) => entry.type));

/**
 * Asking the knowledge base a question (module 17.05).
 *
 * `mode` is exposed because the two halves fail differently and somebody
 * debugging "why did it not find this" needs to be able to isolate one.
 */
export const retrieveSchema = z
  .object({
    agentId: uuid,
    query: z.string().trim().min(2).max(2000),
    topK: z.coerce.number().int().min(1).max(20).optional(),
    /// `0` is meaningful — "show me everything, however weak" — so it is
    /// allowed rather than treated as unset.
    minScore: z.coerce.number().min(0).max(1).optional(),
    mode: z.enum(['hybrid', 'vector', 'keyword']).default('hybrid'),
    dataSourceIds: z.array(uuid).max(50).optional(),
  })
  .strict();

export const agentIdParam = z.object({ id: uuid }).strict();

/**
 * Asking an agent a question (Phase 18).
 *
 * `persist: false` is the playground's dry run — try a prompt without leaving a
 * conversation in the customer's own transcript list.
 */
export const askSchema = z
  .object({
    agentId: uuid,
    question: z.string().trim().min(1).max(4000),
    conversationId: uuid.optional(),
    persist: z.boolean().default(true),
  })
  .strict();

export const conversationIdParam = z.object({ id: uuid }).strict();

export const listConversationsQuerySchema = z
  .object({
    agentId: uuid.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
