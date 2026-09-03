import { z } from 'zod';

/**
 * The v1 public API's request shapes (modules 26.01, 26.05).
 *
 * ## Strict objects, on purpose
 *
 * Every object here is `.strict()`, so an unrecognised field is a 400 rather
 * than a shrug. On a public API that is a kindness: a caller who typed
 * `agent_id` instead of `agentId` finds out immediately, rather than wondering
 * for an afternoon why their agent selection is ignored.
 *
 * It is also what makes the freeze safe in the other direction. Silently
 * dropping unknown input means a field we add in v2 would already "work"
 * against v1 in a way nobody designed.
 */

const uuid = z.string().uuid('That is not a valid id.');

/** Shared by every endpoint that can name an agent. */
const agentId = uuid.optional();

export const askSchema = z
  .object({
    question: z.string().trim().min(1, 'A question is required.').max(4000),
    agentId,
    /*
     * Continues a thread. Either ours, or the caller's own id via
     * `externalId` — most integrations already have a thread id of their own
     * (a ticket number, a session), and making them store ours as well is a
     * migration nobody wants to do.
     */
    conversationId: uuid.optional(),
    externalId: z.string().trim().min(1).max(200).optional(),
    /*
     * Who is asking, as the caller knows them. Optional, and never trusted for
     * authorisation — it is for the transcript, so a human reading it later
     * knows which of their customers this was.
     */
    endUser: z
      .object({
        identifier: z.string().trim().min(1).max(200),
        name: z.string().trim().max(200).optional(),
        meta: z.record(z.unknown()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const listConversationsQuerySchema = z
  .object({
    agentId,
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const listDocumentsQuerySchema = z
  .object({
    agentId,
    status: z
      .enum(['UPLOADED', 'SCANNING', 'PARSING', 'CHUNKING', 'EMBEDDING', 'INDEXED', 'FAILED', 'ARCHIVED'])
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const addDocumentSchema = z
  .object({
    title: z.string().trim().min(1, 'A title is required.').max(200),
    /*
     * Text, not a file. An API caller has a CMS row or a help-centre article,
     * not a multipart form — and the dashboard already covers files.
     *
     * The ceiling matches the platform's own limit for a text source, so a
     * caller is refused here with a clear message rather than deeper in the
     * pipeline with a vaguer one.
     */
    content: z.string().min(1, 'Some content is required.').max(10 * 1024 * 1024),
    agentId,
  })
  .strict();

export const addWebsiteSchema = z
  .object({
    url: z.string().trim().url('That is not a valid URL.'),
    agentId,
    depth: z.coerce.number().int().min(0).max(3).default(1),
    maxPages: z.coerce.number().int().min(1).max(200).optional(),
    refreshInterval: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']).nullish(),
  })
  .strict();

export const idParamSchema = z.object({ id: uuid }).strict();

/**
 * Closing takes no arguments.
 *
 * An empty strict object rather than no schema at all, so a caller who posts
 * something is told it was not understood instead of having it silently
 * dropped — which is how somebody ends up believing a parameter works.
 */
export const closeConversationSchema = z.object({}).strict();
