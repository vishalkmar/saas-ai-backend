import { z } from 'zod';

/**
 * Chat request shapes (Phase 20).
 */

const uuid = z.string().uuid();

/**
 * A turn in a conversation (modules 20.01, 20.03).
 *
 * The same body serves the streaming and non-streaming endpoints, so a client
 * can switch between them by changing a URL and nothing else.
 */
export const chatSchema = z
  .object({
    agentId: uuid,
    question: z.string().trim().min(1).max(4000),
    conversationId: uuid.optional(),
    /**
     * Answer with the unpublished draft persona instead of the live one
     * (module 20.04).
     *
     * The playground's whole purpose: try a persona on real documents before
     * anyone else is exposed to it. Ignored when there is no draft, so a client
     * that leaves it on does not break when the draft is published.
     */
    useDraft: z.boolean().default(false),
    /*
     * `false` answers without leaving a transcript. Feedback then has no
     * message to attach to, which is the honest trade and is why it defaults on.
     */
    persist: z.boolean().default(true),
  })
  .strict();

/** Feedback on one answer (module 20.07). */
export const messageFeedbackSchema = z
  .object({
    // `null` clears it: a mis-click must be recoverable, and "no opinion" is a
    // different thing from a thumbs-down.
    feedback: z.enum(['POSITIVE', 'NEGATIVE']).nullable(),
    comment: z.string().trim().max(2000).optional(),
  })
  .strict();

/** A rating for the visit as a whole (module 20.07). */
export const conversationRatingSchema = z
  .object({
    rating: z.coerce.number().int().min(1).max(5),
    comment: z.string().trim().max(2000).optional(),
  })
  .strict();

export const messageIdParam = z.object({ id: uuid }).strict();
