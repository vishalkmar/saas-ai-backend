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
