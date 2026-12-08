import { z } from 'zod';

const trimmed = (max) => z.string().trim().max(max);

/**
 * The company details a customer may edit about themselves.
 *
 * `slug` and `status` are absent on purpose, not merely optional: the slug is
 * baked into widget embed codes and API examples already deployed, and status
 * is an admin provisioning decision. A field that is not in the schema cannot
 * be set by a crafted request, which is a stronger guarantee than a filter.
 */
export const updateProfileSchema = z
  .object({
    name: trimmed(160).min(1).optional(),
    legalName: trimmed(200).nullish(),
    contactEmail: z.string().trim().email().optional(),
    contactPhone: trimmed(40).nullish(),
    website: z.string().trim().url().max(500).nullish().or(z.literal('')),
    industry: trimmed(120).nullish(),
    addressLine1: trimmed(200).nullish(),
    addressLine2: trimmed(200).nullish(),
    city: trimmed(120).nullish(),
    state: trimmed(120).nullish(),
    postalCode: trimmed(20).nullish(),
    country: z.string().trim().length(2).toUpperCase().optional(),
    gstin: trimmed(20).nullish(),
    timezone: trimmed(64).optional(),
  })
  .strict();

export const updateBrandingSchema = z
  .object({
    logoUrl: z.string().trim().url().max(1000).nullish().or(z.literal('')),
    /// `#RRGGBB`. Constrained because it is interpolated into the widget's CSS,
    /// and an unvalidated colour is a way to inject a style rule.
    brandColor: z
      .string()
      .trim()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Use a six-digit hex colour, like #4F46E5')
      .nullish()
      .or(z.literal('')),
  })
  .strict();

/// A built-in role by name, or one of the workspace's own by id (Phase 40.6).
const roleChoice = z.union([z.enum(['OWNER', 'EDITOR', 'DEVELOPER']), z.string().uuid()], {
  errorMap: () => ({ message: 'Choose a role' }),
});

export const inviteMemberSchema = z.object({
  email: z.string().trim().email().max(200),
  firstName: trimmed(80).min(1, 'A first name is required'),
  lastName: trimmed(80).min(1, 'A last name is required'),
  /// OWNER is invitable — a company can have several, and needing an admin to
  /// add a second one is a support ticket for something the customer owns.
  role: roleChoice,
});

export const changeRoleSchema = z.object({
  role: roleChoice,
});

/// Phase 40.6: a workspace's own role.
export const tenantRoleSchema = z
  .object({
    name: trimmed(60).min(1, 'A name is required'),
    description: trimmed(300).optional(),
    permissions: z.array(z.string().max(60)).max(100),
  })
  .strict();

export const updateTenantRoleSchema = tenantRoleSchema
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change' });

/// Built-in roles by name, custom roles by id.
export const roleIdParam = z.object({
  id: z.union([z.enum(['OWNER', 'EDITOR', 'DEVELOPER']), z.string().uuid()]),
});

export const memberIdParam = z.object({ id: z.string().uuid() });

export const overviewQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

export const searchQuerySchema = z.object({
  q: z.string().trim().max(120).default(''),
  limit: z.coerce.number().int().min(1).max(20).default(5),
});
