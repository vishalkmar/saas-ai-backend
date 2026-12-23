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

/**
 * A staff Login ID (Phase 40.3): `ravi.shah`, `finance-01`. Lowercase letters,
 * digits, dot, dash and underscore; never an `@`, so it cannot be mistaken
 * for an email address at sign-in.
 */
export const loginIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Use at least 3 characters')
  .max(40, 'Use at most 40 characters')
  .regex(
    /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/,
    'Use letters, digits, dots, dashes or underscores, starting and ending with a letter or digit',
  );

/** Admin sign-in takes a Login ID or the work email in `login`; `email` is still accepted. */
export const adminLoginSchema = z
  .object({
    login: z.string().trim().toLowerCase().min(1, 'Enter your Login ID or email').max(254).optional(),
    email: z.string().trim().toLowerCase().min(1).max(254).optional(),
    password: z.string().min(1, 'Enter your password').max(200),
  })
  .refine((value) => value.login || value.email, { message: 'Enter your Login ID or email', path: ['login'] })
  .transform(({ login, email, password }) => ({ login: login ?? email, password }));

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

// --- two-step sign-in (Phase 40.4) ---------------------------------------------

/** A 6-digit app code or a recovery code (`k7m2p-x9q4r`). */
const secondFactorCode = z.string().trim().min(6, 'Enter the code').max(20);

export const secondFactorLoginSchema = z
  .object({ challenge: z.string().min(20).max(2000), code: secondFactorCode })
  .strict();

/** A 6-digit code emailed to the account's own address (security phase). */
const emailCode = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code we emailed you');

export const twoFactorPasswordSchema = z
  .object({ password: z.string().min(1).max(200), emailCode })
  .strict();
export const twoFactorCodeSchema = z.object({ code: secondFactorCode }).strict();
export const twoFactorRecoverySchema = z.object({ code: secondFactorCode, emailCode }).strict();
export const twoFactorDisableSchema = z
  .object({ password: z.string().min(1).max(200), code: secondFactorCode, emailCode })
  .strict();
export const twoFactorEmailMethodSchema = z
  .object({ enabled: z.boolean(), password: z.string().min(1).max(200), emailCode })
  .strict();
export const stepUpCodeSchema = z
  .object({ purpose: z.enum(['mfa.enable', 'mfa.disable', 'mfa.recovery', 'staff.mfa_reset']) })
  .strict();
export const challengeResendSchema = z.object({ challenge: z.string().min(20).max(2000) }).strict();
export const staffTwoFactorResetSchema = z.object({ emailCode }).strict();

/** Phase 48.7: the website sign-up form. */
export const signupSchema = z
  .object({
    firstName: z.string().trim().min(1, 'Enter your first name').max(60),
    lastName: z.string().trim().min(1, 'Enter your last name').max(60),
    company: z.string().trim().min(2, 'Enter your company name').max(80),
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(200),
    password: passwordSchema,
    acceptTerms: z.literal(true, { errorMap: () => ({ message: 'Accept the terms to continue' }) }),
  })
  .strict();

export const signupVerifySchema = z
  .object({ signupId: z.string().uuid(), code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') })
  .strict();

export const signupResendSchema = z.object({ signupId: z.string().uuid() }).strict();
