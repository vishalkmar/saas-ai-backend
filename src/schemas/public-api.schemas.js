import { z } from 'zod';

/**
 * The v1 public API's request shapes (modules 26.01, 26.05).
 *
 * ## Strict objects, on purpose
 *
 * Every object here is `.strict()`, so an unrecognised field is a 422 rather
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
const agentId = uuid
  .describe(
    'Select an agent in this workspace. A bound key uses its agent and refuses a different requested agent. An unbound key defaults to the default/oldest available agent when omitted.',
  )
  .optional();

export const askSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(1, 'A question is required.')
      .max(4000)
      .describe(
        'The question to answer. Leading and trailing whitespace is removed; an empty result is rejected.',
      ),
    agentId,
    /*
     * Continues a thread. Either ours, or the caller's own id via
     * `externalId` — most integrations already have a thread id of their own
     * (a ticket number, a session), and making them store ours as well is a
     * migration nobody wants to do.
     */
    conversationId: uuid
      .describe(
        'Continue an existing conversation belonging to the selected agent and workspace. Takes precedence over externalId.',
      )
      .optional(),
    externalId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe(
        'Your thread identifier, looked up within workspace and channel. Include agent and end-user identity to avoid collisions. Not an idempotency key; repeated requests can add multiple turns.',
      )
      .optional(),
    /*
     * Who is asking, as the caller knows them. Optional, and never trusted for
     * authorisation — it is for the transcript, so a human reading it later
     * knows which of their customers this was.
     */
    endUser: z
      .object({
        identifier: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe('Your identifier for the person asking; transcript metadata, not authorization.'),
        name: z.string().trim().max(200).describe('Optional display name for the transcript.').optional(),
        meta: z.record(z.unknown()).describe('Additional JSON metadata. Do not include secrets.').optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const listConversationsQuerySchema = z
  .object({
    agentId,
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .describe('Maximum newest records returned. No cursor or offset pagination is currently available.')
      .default(50),
  })
  .strict();

export const listDocumentsQuerySchema = z
  .object({
    agentId,
    status: z
      .enum(['UPLOADED', 'SCANNING', 'PARSING', 'CHUNKING', 'EMBEDDING', 'INDEXED', 'FAILED', 'ARCHIVED'])
      .optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .describe(
        'Maximum newest matching sources returned. No cursor or offset pagination is currently available.',
      )
      .default(50),
  })
  .strict();

export const addDocumentSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, 'A title is required.')
      .max(200)
      .describe('Source title, used to derive a Markdown filename.'),
    /*
     * Text, not a file. An API caller has a CMS row or a help-centre article,
     * not a multipart form — and the dashboard already covers files.
     *
     * The ceiling matches the platform's own limit for a text source, so a
     * caller is refused here with a clear message rather than deeper in the
     * pipeline with a vaguer one.
     */
    content: z
      .string()
      .min(1, 'Some content is required.')
      .max(10 * 1024 * 1024)
      .describe(
        'Plain text or Markdown. Although this field validator permits 10 MiB of characters, the current JSON transport limits the entire encoded request to 1 MiB. Use dashboard file uploads for larger sources.',
      ),
    agentId,
  })
  .strict();

export const addWebsiteSchema = z
  .object({
    url: z
      .string()
      .trim()
      .url('That is not a valid URL.')
      .describe('Starting public HTTP(S) URL. Unsafe destinations and disallowed crawls are refused.'),
    agentId,
    depth: z.coerce
      .number()
      .int()
      .min(0)
      .max(3)
      .describe('Link depth from the starting page. Zero fetches only that page.')
      .default(1),
    maxPages: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .describe('Requested page cap; plan and crawler limits can further restrict it.')
      .optional(),
    refreshInterval: z
      .enum(['DAILY', 'WEEKLY', 'MONTHLY'])
      .describe(
        'Accepted configuration values. Current limitation: the scheduler recognizes lowercase daily/weekly dashboard values and does not schedule these uppercase API values. Use the dashboard for scheduled recrawls; monthly is not implemented.',
      )
      .nullish(),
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
