import { z } from 'zod';

import { emailSchema } from './auth.schemas.js';

/**
 * Contract request shapes.
 *
 * Money always arrives as an integer in minor units — a contract that says
 * ₹99,999.00 and an invoice that says ₹99,999.01 is a dispute, and floats
 * produce exactly that.
 */

const minorAmount = z.coerce
  .number()
  .int('Amounts must be whole paise — send 9999900 for ₹99,999.00')
  .min(0)
  .max(1_000_000_000_00);

export const createContractSchema = z
  .object({
    leadId: z.string().uuid().optional(),
    tenantId: z.string().uuid().optional(),
    planId: z.string().uuid(),
    templateKey: z.string().trim().max(60).optional(),

    billingCycle: z.enum(['MONTHLY', 'YEARLY']).default('MONTHLY'),
    termMonths: z.coerce.number().int().min(1).max(120).default(12),
    startsAt: z.coerce.date().optional(),
    /** How long the customer has to sign before the offer lapses. */
    validForDays: z.coerce.number().int().min(1).max(180).default(30),

    signerName: z.string().trim().min(1).max(120).optional(),
    signerEmail: emailSchema.optional(),

    /**
     * Enterprise deals are negotiated, so the plan's list price is a starting
     * point rather than the answer (module 4.10). Supplying either amount marks
     * the contract as custom-priced and records that in the audit log.
     */
    setupFeeMinor: minorAmount.optional(),
    recurringAmountMinor: minorAmount.optional(),
    customTerms: z.record(z.unknown()).optional(),
  })
  // A contract belongs to a prospect *or* an existing customer. Neither means
  // nothing to send it to; both means an ambiguous record that reporting on
  // conversion cannot interpret.
  .refine((body) => Boolean(body.leadId) !== Boolean(body.tenantId), {
    message: 'Provide exactly one of leadId or tenantId',
    path: ['leadId'],
  });

export const sendContractSchema = z.object({
  signerName: z.string().trim().min(1).max(120).optional(),
  signerEmail: emailSchema.optional(),
  message: z.string().trim().max(1000).optional(),
});

export const signContractSchema = z.object({
  /**
   * A typed name is the signature. It is only evidence when paired with what
   * was agreed, so `agreedToTermsHash` binds the click to the exact document
   * the signer was shown.
   */
  signerName: z.string().trim().min(2, 'Type your full name to sign').max(120),
  agreedToTerms: z.literal(true, {
    errorMap: () => ({ message: 'You must accept the terms to sign' }),
  }),
});

export const cancelContractSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason').max(500),
});

export const listContractsQuerySchema = z.object({
  status: z.enum(['DRAFT', 'SENT', 'VIEWED', 'SIGNED', 'EXPIRED', 'CANCELLED']).optional(),
  leadId: z.string().uuid().optional(),
  tenantId: z.string().uuid().optional(),
  planId: z.string().uuid().optional(),
  q: z.string().trim().max(120).optional(),
  /** Contracts whose term ends within N days — feeds the renewals view. */
  expiringInDays: z.coerce.number().int().min(1).max(365).optional(),
  sort: z.enum(['createdAt', 'sentAt', 'signedAt', 'endsAt']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const contractIdParam = z.object({
  id: z.string().uuid('Invalid contract id'),
});

export const signingTokenParam = z.object({
  token: z.string().min(20).max(500),
});

export const upsertTemplateSchema = z.object({
  key: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/, 'Use lowercase letters, numbers and hyphens'),
  name: z.string().trim().min(1).max(120),
  bodyMarkdown: z.string().trim().min(20, 'A contract needs a body').max(200_000),
  variables: z.record(z.string()).optional(),
  isActive: z.boolean().default(true),
});
