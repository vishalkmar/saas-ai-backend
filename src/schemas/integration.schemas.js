import { z } from 'zod';

/**
 * Integration request shapes (Phase 22).
 */

const uuid = z.string().uuid();

/**
 * Connecting a channel (module 22.01).
 *
 * `credentials` is deliberately a loose record: each type needs different
 * fields, and the required ones are declared once in `integration.service.js`
 * alongside which of them are secret. Duplicating that list here would give two
 * places to forget when a type is added.
 *
 * The bounds are still real — a token is a token, not a file upload.
 */
export const connectIntegrationSchema = z
  .object({
    // DATABASE was missing (2026-12-11): the dashboard's database form was refused.
    type: z.enum(['WHATSAPP', 'EMAIL', 'TELEGRAM', 'DATABASE']),
    agentId: uuid,
    // 8,000: an SSH private key in PEM form is up to ~3,300 characters.
    credentials: z.record(z.string().trim().max(8000)).refine(
      (value) => Object.keys(value).length > 0,
      { message: 'Some credentials are needed.' },
    ),
    config: z.record(z.union([z.string().max(1000), z.number(), z.boolean()])).optional(),
  })
  .strict();

export const integrationIdParam = z.object({ id: uuid }).strict();

/**
 * A WhatsApp number, as Meta wants it.
 *
 * Digits only, no `+`, no spaces, no dashes — Meta rejects anything else, and a
 * customer typing "+44 161 496 0000" from their contacts is the normal case
 * rather than the exception. Normalised here so the error is never theirs.
 */
const whatsappNumber = z
  .string()
  .trim()
  .min(6)
  .max(20)
  .transform((value) => value.replace(/[^\d]/g, ''))
  .refine((value) => value.length >= 8 && value.length <= 15, {
    message: 'That does not look like a phone number with a country code.',
  });

/** The setup screen's test send (module 22.07). */
export const testSendSchema = z
  .object({
    to: whatsappNumber,
    text: z.string().trim().min(1).max(1000).default('This is a test from your AI agent.'),
  })
  .strict();

/** Sending an approved template (module 22.04). */
export const templateSendSchema = z
  .object({
    to: whatsappNumber,
    /*
     * Meta's own constraint on template names: lowercase letters, digits and
     * underscores. Worth enforcing here so a customer sees why rather than
     * getting "(#132001) Template name does not exist" from Meta.
     */
    template: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[a-z0-9_]+$/, 'A template name is lowercase letters, digits and underscores.'),
    language: z.string().trim().min(2).max(10).default('en'),
    /** Fills `{{1}}`, `{{2}}`… in the order Meta approved them. */
    variables: z.array(z.string().max(1000)).max(20).default([]),
  })
  .strict();

/**
 * Email channel settings (module 23.06).
 *
 * `autoSend` is deliberately its own endpoint rather than part of the
 * credentials payload: turning it on is the decision that lets an agent answer
 * a company's support mail unsupervised, and it should not be something that
 * rides along with a password change.
 */
export const emailSettingsSchema = z
  .object({
    autoSend: z.boolean().optional(),
    mailbox: z.string().trim().min(1).max(120).optional(),
    /*
     * Bounded well below anything that could be a runaway. The defaults (5 per
     * sender, 100 per mailbox, per hour) exist because nothing legitimate needs
     * more, and the ceiling here exists because a customer raising it to 10,000
     * has misunderstood what it is for.
     */
    perSenderLimit: z.coerce.number().int().min(1).max(50).optional(),
    perMailboxLimit: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

/** Approving a drafted reply, optionally after editing it. */
export const sendDraftSchema = z
  .object({
    text: z.string().trim().min(1).max(20_000).optional(),
  })
  .strict();

export const messageIdParam = z.object({ id: uuid }).strict();

/**
 * Which tables the agent may read (module 24.03).
 *
 * `schema.table`, verified against the real database before it is stored — a
 * typo here would otherwise become an agent that silently cannot answer.
 */
export const shareTablesSchema = z
  .object({
    allowedTables: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(200)
          /*
           * Letters, digits, underscores and one dot. Anything else is either a
           * quoted identifier this build does not support or an attempt to get
           * something past the guard by way of the allow-list itself.
           */
          .regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)?$/, 'Use schema.table, letters and digits only.'),
      )
      .max(100),
  })
  .strict();

/** Reading the query log (module 24.06). */
export const queryLogQuerySchema = z
  .object({
    outcome: z.enum(['ran', 'blocked', 'failed']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

/** Trying a question against the database from the setup screen. */
export const tryQuestionSchema = z
  .object({
    question: z.string().trim().min(1).max(1000),
  })
  .strict();
