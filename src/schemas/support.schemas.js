import { z } from 'zod';

/**
 * Support ticket request shapes (Phase 31).
 */

const priority = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const status = z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED']);
const body = z.string().trim().min(1, 'Write a message.').max(20_000);

export const ticketIdParam = z.object({ id: z.string().uuid() }).strict();

export const raiseTicketSchema = z
  .object({
    subject: z.string().trim().min(5, 'Give the ticket a short subject.').max(160),
    description: z.string().trim().min(10, 'Describe the problem in a sentence or two.').max(20_000),
    priority: priority.default('NORMAL'),
    category: z.enum(['technical', 'billing', 'account', 'training', 'integrations', 'other']).optional(),
  })
  .strict();

export const tenantReplySchema = z.object({ body }).strict();

export const listTenantTicketsQuery = z
  .object({ status: status.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) })
  .strict();

export const staffReplySchema = z
  .object({
    body,
    /** An internal note: never shown to the customer, never a first response. */
    internal: z.boolean().default(false),
    /** Move the ticket in the same step — "replied, now waiting on the customer". */
    status: status.optional(),
  })
  .strict();

export const updateTicketSchema = z
  .object({
    status: status.optional(),
    priority: priority.optional(),
    category: z.string().trim().max(60).nullable().optional(),
    assignedToId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

export const queueQuerySchema = z
  .object({
    status: z.union([status, z.enum(['active', 'all'])]).default('active'),
    priority: priority.optional(),
    assignee: z.union([z.enum(['me', 'unassigned']), z.string().uuid()]).optional(),
    tenantId: z.string().uuid().optional(),
    breached: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();
