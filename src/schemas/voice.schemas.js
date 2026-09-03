import { z } from 'zod';

import { queryBoolean } from './query.js';

/**
 * Voice request shapes (Phase 21).
 */

const uuid = z.string().uuid();

/** Opening a call (module 21.01). */
export const openCallSchema = z
  .object({
    agentId: uuid,
    /** The playground's draft mode, as in Phase 20. */
    useDraft: z.boolean().default(false),
    /**
     * Ask for the call to be recorded.
     *
     * Honoured only where the deployment allows it, and the caller is told
     * before anything is kept. A request is not consent.
     */
    record: z.boolean().default(false),
  })
  .strict();

export const callIdParam = z.object({ id: uuid }).strict();

/**
 * What a client says about the audio it is posting.
 *
 * The audio itself is the raw request body — a container, not JSON. Sending it
 * base64 inside a JSON envelope would inflate every utterance by a third and
 * buffer it twice for nothing.
 */
export const utteranceQuerySchema = z
  .object({
    mimeType: z.string().trim().max(100).default('audio/webm'),
    /**
     * A partial segment: transcribe it and return the words, but do not ask the
     * agent. This is what makes the transcript appear while somebody is still
     * speaking, and it must never reach the agent — answering half a sentence
     * is worse than waiting for the whole one.
     */
    interim: queryBoolean(false),
    /** `false` returns text only, for a client that does its own speech. */
    speak: queryBoolean(true),
  })
  .strict();

export const consentSchema = z.object({ consented: z.boolean() }).strict();

/** Speaking a specific piece of text — the greeting, or a client-side prompt. */
export const speakSchema = z
  .object({
    text: z.string().trim().min(1).max(2000),
    voice: z.string().trim().max(60).optional(),
  })
  .strict();
