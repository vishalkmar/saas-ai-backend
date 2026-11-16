import { z } from 'zod';

/**
 * Request shapes for the admin console's own administration (Phase 36):
 * staff, the audit log, and the system overview.
 */

export const ADMIN_ROLES = ['SUPER_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_AGENT', 'SALES'];

const name = z.string().trim().min(1).max(80);

export const staffIdParam = z.object({ id: z.string().uuid() }).strict();

export const inviteStaffSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('That is not an email address.').max(254),
    firstName: name,
    lastName: name,
    role: z.enum(ADMIN_ROLES),
  })
  .strict();

export const updateStaffSchema = z
  .object({
    role: z.enum(ADMIN_ROLES).optional(),
    // Disable and re-enable. Deleting staff is not offered: their name stays on
    // the leads, tickets and audit records they touched.
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
  })
  .strict()
  .refine((value) => value.role !== undefined || value.status !== undefined, {
    message: 'Nothing to change.',
  });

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
