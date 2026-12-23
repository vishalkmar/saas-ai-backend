import { z } from 'zod';

import { emailSchema } from './auth.schemas.js';

/**
 * Tenant provisioning request shapes.
 *
 * Every destructive or money-affecting action here requires a written reason.
 * Suspending a customer, changing what they pay, or closing their account are
 * things somebody will ask about months later — "who did this and why" has to
 * be answerable from the audit log alone.
 */

const reason = (min = 5) =>
  z.string().trim().min(min, 'Give a reason — it is recorded in the audit log').max(500);

export const activateTenantSchema = z.object({
  /** The signed contract authorising activation. */
  contractId: z.string().uuid('Select the signed contract'),
  /** Defaults to the contract's plan; only supply it to deliberately differ. */
  planId: z.string().uuid().optional(),

  owner: z.object({
    email: emailSchema,
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
  }),

  /** Name for the first agent. A workspace with no agent has nothing to do. */
  agentName: z.string().trim().min(1).max(120).default('Support Assistant'),
  /** Skip the welcome email when onboarding is being done on a call. */
  sendWelcomeEmail: z.boolean().default(true),
});

export const suspendTenantSchema = z.object({
  reason: reason(),
});

export const reactivateTenantSchema = z.object({
  reason: reason(),
});

export const changePlanSchema = z.object({
  planId: z.string().uuid('Select a plan'),
  billingCycle: z.enum(['MONTHLY', 'YEARLY']).optional(),
  /**
   * Negotiated amount, in minor units. Omitted means the plan's list price for
   * the chosen cycle.
   */
  amountMinor: z.coerce.number().int().min(0).max(1_000_000_000_00).optional(),
  reason: reason(),
});

export const offboardTenantSchema = z.object({
  reason: reason(),
  /**
   * How long their data survives before the deletion sweep can touch it.
   * Long enough to change their mind or ask for an export; short enough that
   * "we still have it" stops being true quickly.
   */
  retentionDays: z.coerce.number().int().min(0).max(3650).default(90),
});

export const listTenantsQuerySchema = z.object({
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'CHURNED']).optional(),
  planId: z.string().uuid().optional(),
  accountManagerId: z.string().uuid().optional(),
  source: z.enum(['self_serve', 'contract']).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['createdAt', 'activatedAt', 'name']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const tenantIdParam = z.object({
  id: z.string().uuid('Invalid tenant id'),
});
