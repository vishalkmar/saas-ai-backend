import { z } from 'zod';

/**
 * Widget request shapes (Phase 25).
 *
 * Everything here arrives from a stranger's browser on somebody else's website,
 * so the bounds are the first thing that runs.
 */

const uuid = z.string().uuid();

/** A public widget key, as `issueApiKey` mints them. */
const publicKey = z.string().trim().min(20).max(120);

export const widgetConfigQuerySchema = z.object({ key: publicKey }).strict();

export const widgetAskSchema = z
  .object({
    key: publicKey,
    question: z.string().trim().min(1).max(2000),
    /*
     * The browser's own id for this conversation. Bounded and character-limited
     * because it becomes a conversation's `externalId` — a field that is
     * indexed, logged and shown in a transcript list.
     */
    sessionId: z
      .string()
      .trim()
      .min(4)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, 'That is not a session id.')
      .optional(),
  })
  .strict();

/**
 * A domain the widget may run on (module 25.03).
 *
 * A hostname, not a URL: `example.com`, never `https://example.com/path`. The
 * check compares against the origin's hostname, and accepting a URL here would
 * mean a customer registering something that could never match.
 */
const domain = z
  .string()
  .trim()
  .min(3)
  .max(253)
  .transform((value) =>
    value
      .toLowerCase()
      // Forgiving about the two mistakes everybody makes, rather than rejecting
      // them: a pasted URL and a trailing slash.
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, ''),
  )
  .refine((value) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(value) || value === 'localhost', {
    message: 'Use a domain like example.com.',
  });

/**
 * Configuring the widget (module 25.06).
 *
 * At least one domain, always. `issueApiKey` refuses a widget key without one
 * and this refuses it earlier with a better message — a key locked to nothing
 * is a key with no protection at all.
 */
export const configureWidgetSchema = z
  .object({
    agentId: uuid,
    allowedDomains: z.array(domain).min(1).max(20),
    appearance: z
      .object({
        title: z.string().trim().min(1).max(60).optional(),
        subtitle: z.string().trim().max(120).optional(),
        greeting: z.string().trim().max(500).optional(),
        placeholder: z.string().trim().min(1).max(80).optional(),
        /*
         * A hex colour, and nothing else. It is interpolated straight into the
         * widget's stylesheet, so anything that is not a colour is a way to
         * write CSS onto a customer's own page.
         */
        primaryColor: z
          .string()
          .trim()
          .regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #2563eb.')
          .optional(),
        position: z.enum(['left', 'right']).optional(),
        launcherLabel: z.string().trim().min(1).max(30).optional(),
        showBranding: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
