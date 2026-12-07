import { z } from 'zod';

/** Inbox request shapes (Phase 39). */

export const conversationIdParam = z.object({ id: z.string().uuid() }).strict();
export const messageIdParam = z.object({ id: z.string().uuid() }).strict();

export const listInboxQuery = z
  .object({
    folder: z.enum(['all', 'new', 'open', 'resolved', 'spam']).default('all'),
    search: z.string().trim().max(100).optional(),
    channel: z.enum(['WHATSAPP', 'WEB_WIDGET', 'EMAIL', 'VOICE', 'TELEGRAM']).optional(),
    assignee: z.union([z.enum(['me', 'unassigned']), z.string().uuid()]).optional(),
    cursor: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  })
  .strict();

export const threadQuery = z.object({ before: z.string().datetime().optional() }).strict();

export const updateConversationSchema = z
  .object({
    status: z.enum(['OPEN', 'RESOLVED']).optional(),
    assignedToId: z.string().uuid().nullable().optional(),
    pinned: z.boolean().optional(),
    spam: z.boolean().optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

export const updateContactSchema = z
  .object({
    name: z.string().trim().max(120).optional(),
    email: z.union([z.string().trim().email('Enter a valid email address.').max(254), z.literal('')]).optional(),
    company: z.string().trim().max(120).optional(),
    leadStatus: z.string().trim().max(60).optional(),
    marketingOptIn: z.boolean().nullable().optional(),
    ownerId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

export const replySchema = z.object({ text: z.string().trim().min(1, 'Write a message.').max(4096) }).strict();
export const noteSchema = z.object({ body: z.string().trim().min(1, 'Write a note.').max(5000) }).strict();
