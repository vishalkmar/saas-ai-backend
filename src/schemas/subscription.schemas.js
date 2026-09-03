import { z } from 'zod';

import { queryBoolean } from './query.js';

const reason = z.string().trim().min(3, 'Give a reason — it is recorded in the audit log').max(500);

/**
 * When a plan change takes effect.
 *
 * `auto` is the one to use unless there is a specific reason not to: it applies
 * upgrades immediately and defers downgrades to the end of the period the
 * customer has already paid for. The overrides exist because support sometimes
 * needs them, and they are logged with a reason for exactly that reason.
 */
export const changeSubscriptionPlanSchema = z.object({
  planId: z.string().uuid(),
  billingCycle: z.enum(['MONTHLY', 'YEARLY']).optional(),
  /** A negotiated price. Omit to use the plan's list price. */
  amountMinor: z.coerce.number().int().min(0).max(1_000_000_000_00).optional(),
  effective: z.enum(['auto', 'immediate', 'period_end']).default('auto'),
  reason: reason.optional(),
});

/**
 * The cancellation form.
 *
 * `feedback` is optional and free text, deliberately. A required dropdown of
 * five reasons produces five reasons, all of them "Other".
 */
export const cancelSubscriptionSchema = z.object({
  reason: z
    .enum([
      'too_expensive',
      'missing_features',
      'not_using_it',
      'switched_provider',
      'business_closed',
      'other',
    ])
    .default('other'),
  feedback: z.string().trim().max(1000).optional(),
});

/** Admin-only. A customer cancelling their own plan never ends service today. */
export const adminCancelSubscriptionSchema = cancelSubscriptionSchema.extend({
  immediate: queryBoolean(false),
});

export const resumeSubscriptionSchema = z.object({ reason: reason.optional() });

export const grantCreditSchema = z.object({
  amountMinor: z.coerce.number().int().min(1).max(1_000_000_000_00),
  reason,
});

export const runJobSchema = z.object({
  /**
   * Jobs report what they *would* do unless this is explicitly false. The
   * destructive version of "raise every invoice" should be something an
   * operator opts into, not the default of a button on an admin screen.
   */
  dryRun: queryBoolean(true),
});

export const jobNameParam = z.object({
  name: z.string().regex(/^[a-z-]+:[a-z-]+$/, 'A job name looks like "billing:recurring"'),
});

export const tenantIdParam = z.object({ tenantId: z.string().uuid() });
