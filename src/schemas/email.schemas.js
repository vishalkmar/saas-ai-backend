import { z } from 'zod';

import { EMAIL_CATEGORIES, SUPPRESSIBLE_CATEGORIES } from '../config/email-templates.js';

/** `billing.receipt` — area, then event. */
export const templateKeyParam = z.object({
  key: z.string().regex(/^[a-z_]+\.[a-z_]+$/, 'A template key looks like "billing.receipt"'),
});

export const saveTemplateSchema = z.object({
  subject: z.string().trim().min(1, 'A subject is required').max(200),
  htmlBody: z.string().trim().min(1, 'A body is required').max(50_000),
  /// Optional: `htmlToText` derives one when this is absent. Worth writing by
  /// hand only when the automatic version reads badly.
  textBody: z.string().trim().max(20_000).nullish(),
});

export const previewTemplateSchema = z.object({
  /// Overrides for the sample data, so an admin can check a long company name
  /// or a zero amount without editing the template.
  data: z.record(z.unknown()).optional(),
  /// Unsaved edits. Lets the editor preview before committing a version.
  draft: z
    .object({
      subject: z.string().max(200),
      htmlBody: z.string().max(50_000),
      textBody: z.string().max(20_000).nullish(),
    })
    .optional(),
});

export const revertTemplateSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason — it is recorded in the audit log').max(500),
});

export const listEmailLogsQuerySchema = z.object({
  tenantId: z.string().uuid().optional(),
  status: z.enum(['QUEUED', 'SENT', 'DELIVERED', 'OPENED', 'BOUNCED', 'FAILED', 'SUPPRESSED']).optional(),
  templateKey: z.string().max(120).optional(),
  category: z.enum(EMAIL_CATEGORIES).optional(),
  q: z.string().trim().max(160).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/**
 * The unsubscribe link's query string.
 *
 * `all` is accepted alongside the suppressible categories — a recipient who
 * wants everything off should not have to click three links. `transactional`
 * is **not** accepted: it is not something anyone can opt out of, and offering
 * it would be a promise that cannot be kept.
 */
export const unsubscribeQuerySchema = z.object({
  email: z.string().email(),
  category: z.enum([...SUPPRESSIBLE_CATEGORIES, 'all']),
  token: z.string().min(16),
});

export const adminSuppressionSchema = z.object({
  email: z.string().email(),
  category: z.enum([...SUPPRESSIBLE_CATEGORIES, 'all']),
  reason: z.enum(['unsubscribed', 'bounced', 'complained', 'manual']).default('manual'),
  note: z.string().trim().max(500).optional(),
});

export const emailHealthQuerySchema = z.object({
  sinceDays: z.coerce.number().int().min(1).max(90).default(7),
});
