import { z } from 'zod';

import { FEATURE_KEYS, QUOTA_KEYS } from '../config/feature-flags.js';

/**
 * Plan configuration request shapes.
 *
 * Feature and quota keys are validated against the registry rather than being
 * accepted as free-form JSON: a typo like `whatapp` would otherwise be stored
 * happily and silently grant nothing forever.
 */

const minorAmount = z.coerce
  .number()
  .int('Amounts must be whole paise — send 3999900 for ₹39,999.00')
  .min(0)
  .max(1_000_000_000_00);

const count = z.coerce.number().int().min(0).max(10_000_000);

/** `{ whatsapp: true, voice_calls: false }` — unknown keys rejected. */
export const featuresSchema = z.record(z.boolean()).refine(
  (features) => Object.keys(features).every((key) => FEATURE_KEYS.includes(key)),
  (features) => ({
    message: `Unknown feature key(s): ${Object.keys(features)
      .filter((k) => !FEATURE_KEYS.includes(k))
      .join(', ')}. Add it to src/config/feature-flags.js first.`,
  }),
);

export const quotasSchema = z.record(count).refine(
  (quotas) => Object.keys(quotas).every((key) => QUOTA_KEYS.includes(key)),
  (quotas) => ({
    message: `Unknown quota key(s): ${Object.keys(quotas)
      .filter((k) => !QUOTA_KEYS.includes(k))
      .join(', ')}`,
  }),
);

export const pricingSchema = z.object({
  monthlyPriceMinor: minorAmount.optional(),
  yearlyPriceMinor: minorAmount.optional(),
  setupFeeMinor: minorAmount.optional(),
  trialDays: z.coerce.number().int().min(0).max(365).optional(),
  overagePer1kMessagesMinor: minorAmount.optional(),
  overagePerCallMinuteMinor: minorAmount.optional(),
});

export const createPlanSchema = z.object({
  key: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/, 'Use lowercase letters, numbers and hyphens'),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).optional(),
  currency: z.string().trim().toUpperCase().length(3).default('INR'),
  isPublic: z.boolean().default(true),
  isActive: z.boolean().default(true),
  isEnterprise: z.boolean().default(false),
  sortOrder: z.coerce.number().int().min(0).max(999).default(0),

  pricing: pricingSchema.default({}),
  quotas: quotasSchema.default({}),
  features: featuresSchema.default({}),
});

/** Identity only — pricing lives on its own endpoint. */
export const updatePlanSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isPublic: z.boolean().optional(),
    isActive: z.boolean().optional(),
    isEnterprise: z.boolean().optional(),
    sortOrder: z.coerce.number().int().min(0).max(999).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  });

/**
 * Pricing, quotas and features are edited together on one endpoint because
 * they are one decision: raising a price usually comes with raising a quota,
 * and splitting them would produce two plan versions for one change.
 */
export const updatePricingSchema = z
  .object({
    pricing: pricingSchema.optional(),
    quotas: quotasSchema.optional(),
    features: featuresSchema.optional(),
  })
  .refine((body) => body.pricing || body.quotas || body.features, {
    message: 'Provide pricing, quotas or features to change',
  });

export const archivePlanSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason').max(500),
});

export const planIdParam = z.object({
  id: z.string().uuid('Invalid plan id'),
});

export const listPlansQuerySchema = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
