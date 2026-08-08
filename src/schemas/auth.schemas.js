import { z } from 'zod';

/**
 * Request shapes for the auth surface. Every one of these is enforced
 * server-side; the matching frontend validation is a convenience only.
 */

/** Normalised at the edge so `Owner@Acme.com ` and `owner@acme.com` are one user. */
export const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email address').max(254);

/**
 * Length is the only requirement that reliably correlates with strength.
 * Composition rules ("one symbol, one digit") push people towards `Password1!`
 * — predictable to an attacker, annoying to everyone else. NIST 800-63B says
 * the same: require length, screen against known-breached passwords, and stop
 * there.
 */
export const passwordSchema = z
  .string()
  .min(12, 'Use at least 12 characters')
  .max(200, 'That password is too long');

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Enter your password').max(200),
});

export const tenantLoginSchema = loginSchema.extend({
  /** Only needed when one address belongs to more than one workspace. */
  tenantSlug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]+$/, 'Invalid workspace')
    .max(80)
    .optional(),
});

export const refreshSchema = z.object({
  /** Optional in the body because the cookie is the primary carrier. */
  refreshToken: z.string().min(20).max(500).optional(),
});

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});

export const resetPasswordSchema = z.object({
  token: z.string().min(20).max(500),
  password: passwordSchema,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

export const sessionIdParam = z.object({
  id: z.string().uuid('Invalid session id'),
});

export const impersonateSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'Explain why you need to view this workspace — it is recorded in the audit log')
    .max(500),
});

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1, 'Give the key a name').max(80),
  type: z.enum(['LIVE', 'TEST', 'PUBLIC_WIDGET']).default('TEST'),
  scopes: z
    .array(z.enum(['chat', 'read', 'train', 'reports', 'admin']))
    .min(1)
    .default(['chat']),
  allowedDomains: z.array(z.string().trim().min(3).max(253)).max(20).default([]),
  agentId: z.string().uuid().optional(),
  expiresAt: z.coerce.date().min(new Date(), 'Expiry must be in the future').optional(),
});

export const apiKeyIdParam = z.object({
  id: z.string().uuid('Invalid API key id'),
});

export const tenantIdParam = z.object({
  id: z.string().uuid('Invalid tenant id'),
});
