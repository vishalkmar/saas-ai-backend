import { z } from 'zod';

import { loginIdSchema, passwordSchema } from './auth.schemas.js';

/**
 * Request shapes for the admin console's own administration (Phase 36):
 * staff, the audit log, and the system overview.
 */

export const ADMIN_ROLES = ['SUPER_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_AGENT', 'SALES'];

const name = z.string().trim().min(1).max(80);

/**
 * Phase 40.4: every role a person holds, by the ids the Roles screen uses —
 * built-in roles by key (`sales`), custom roles by uuid. Replaces the whole set.
 */
const roleIds = z
  .array(z.union([z.string().uuid(), z.enum(['super_admin', 'finance_admin', 'support_agent', 'sales'])]))
  .min(1, 'Give them at least one role.')
  .max(10, 'At most 10 roles per person.');

export const staffIdParam = z.object({ id: z.string().uuid() }).strict();

export const inviteStaffSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('That is not an email address.').max(254),
    firstName: name,
    lastName: name,
    roles: roleIds.optional(),
    // The single-role shapes from before 40.4, still accepted.
    role: z.enum(ADMIN_ROLES).optional(),
    customRoleId: z.string().uuid().nullable().optional(),
    /**
     * Phase 40.3. `invite`: they get an email and choose their own password.
     * `password`: the account is ready now, with a Login ID and a temporary
     * password the Super Admin hands over; they must change it on first sign-in.
     */
    setup: z.enum(['invite', 'password']).default('invite'),
    loginId: loginIdSchema.optional(),
    /** Leave out to have a strong one generated. */
    temporaryPassword: passwordSchema.optional(),
  })
  .strict()
  .refine((value) => value.roles || value.role || value.customRoleId, {
    message: 'Give them at least one role.',
    path: ['roles'],
  })
  .refine((value) => value.setup !== 'password' || value.loginId, {
    message: 'Give them a Login ID to sign in with.',
    path: ['loginId'],
  })
  .refine((value) => value.setup === 'password' || !value.temporaryPassword, {
    message: 'An invited member of staff chooses their own password.',
    path: ['temporaryPassword'],
  });

export const resetStaffPasswordSchema = z
  .object({ temporaryPassword: passwordSchema.optional() })
  .strict();

export const staffSessionParams = z.object({ id: z.string().uuid(), sessionId: z.string().uuid() }).strict();

export const updateStaffSchema = z
  .object({
    roles: roleIds.optional(),
    role: z.enum(ADMIN_ROLES).optional(),
    customRoleId: z.string().uuid().nullable().optional(),
    // Disable and re-enable. Deleting staff is not offered: their name stays on
    // the leads, tickets and audit records they touched.
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    // Phase 40.3. null removes it; they then sign in with their email.
    loginId: loginIdSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

export const auditQuerySchema = z
  .object({
    action: z.string().trim().max(120).optional(),
    entityType: z.string().trim().max(80).optional(),
    actor: z.string().trim().max(254).optional(),
    tenantId: z.string().uuid().optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    before: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

// --- roles (Phase 40.2) --------------------------------------------------------

const roleName = z.string().trim().min(2, 'Give the role a name of at least 2 characters.').max(60);
const permissionList = z.array(z.string().max(80)).max(200);

export const createRoleSchema = z
  .object({
    name: roleName,
    description: z.string().trim().max(240).optional(),
    permissions: permissionList,
  })
  .strict();

export const updateRoleSchema = z
  .object({
    name: roleName.optional(),
    description: z.string().trim().max(240).nullable().optional(),
    permissions: permissionList.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

// Custom roles are addressed by uuid, built-in ones by their key (`sales`).
export const roleIdParam = z
  .object({
    id: z.union([z.string().uuid(), z.enum(['super_admin', 'finance_admin', 'support_agent', 'sales'])]),
  })
  .strict();
