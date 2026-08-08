import { ForbiddenError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { REALM, signAccessToken } from './token.service.js';

const log = createLogger('impersonation');

/**
 * "View as" — an admin seeing a tenant's dashboard exactly as the customer does
 * (module 2.10).
 *
 * Support cannot fix what it cannot see, and asking a customer to screenshot
 * their way through a bug is worse for their privacy than a logged, bounded,
 * read-mostly session. The controls that make it acceptable:
 *
 *   - **No refresh token.** The impersonation token is issued once and expires
 *     with the normal access TTL. There is no way to extend it, so a forgotten
 *     tab cannot become standing access to a customer account.
 *   - **Marked in the token.** The `imp` claim rides in every request, so audit
 *     entries written during the session name the real human, not the customer.
 *   - **Writes are blocked.** `blockDuringImpersonation` guards anything that
 *     moves money, access or data — see authorize.middleware.js.
 *   - **Both ends are audited**, with the reason the admin typed in.
 */

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {{id: string, email: string, role: string}} params.admin
 * @param {string} params.reason  free text, required — it lands in the audit log
 */
export async function startImpersonation({ tenantId, admin, reason }) {
  if (!reason || reason.trim().length < 5) {
    throw new InvalidStateError('A reason is required to view a customer workspace.');
  }

  const tenant = await runAsSystem('admin impersonation crosses the tenant boundary by design', () =>
    prisma.tenant.findUnique({ where: { id: tenantId }, include: { ownerUser: true } }),
  );

  if (!tenant || tenant.deletedAt) throw new NotFoundError('Tenant');
  if (tenant.status === 'CHURNED') {
    throw new InvalidStateError('This workspace has been closed and cannot be viewed.');
  }

  // Impersonate the Owner: it is the role with the fullest view, so support
  // sees everything the customer could see rather than a partial picture.
  const target =
    tenant.ownerUser ??
    (await runAsSystem('find an impersonation target', () =>
      prisma.tenantUser.findFirst({
        where: { tenantId, deletedAt: null, status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
      }),
    ));

  if (!target) {
    throw new InvalidStateError('This workspace has no active user to view it as.');
  }

  await recordAudit({
    action: 'admin.impersonation.started',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    reason,
    after: { impersonatedUserId: target.id, impersonatedEmail: target.email },
    actor: { type: REALM.ADMIN, id: admin.id, email: admin.email },
  });

  log.warn(
    { adminId: admin.id, adminEmail: admin.email, tenantId, targetUserId: target.id, reason },
    'Admin started impersonating a tenant',
  );

  const accessToken = signAccessToken({
    sub: target.id,
    realm: REALM.TENANT,
    role: target.role,
    tenantId,
    // No Session row exists for this token, so `sid` records who authorised it
    // rather than pointing at a refreshable session.
    sid: `impersonation:${admin.id}`,
    imp: { id: admin.id, email: admin.email },
  });

  return {
    accessToken,
    readOnly: true,
    tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name },
    viewingAs: { id: target.id, email: target.email, role: target.role },
  };
}

/**
 * Ending a session is a client-side discard — the token is stateless and
 * short-lived. This exists so the *end* of a view-as session is on the record
 * too, which is what makes the audit trail readable as a story.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {{id: string, email: string}} params.admin
 */
export async function endImpersonation({ tenantId, admin }) {
  await recordAudit({
    action: 'admin.impersonation.ended',
    entityType: 'Tenant',
    entityId: tenantId,
    tenantId,
    actor: { type: REALM.ADMIN, id: admin.id, email: admin.email },
  });

  log.info({ adminId: admin.id, tenantId }, 'Admin ended impersonation');
  return { ended: true };
}

/**
 * Support staff may view; nobody else has a reason to.
 * @param {string} role
 */
export function assertMayImpersonate(role) {
  if (role !== 'SUPER_ADMIN' && role !== 'SUPPORT_AGENT') {
    throw new ForbiddenError('Only Super Admins and Support Agents can view a customer workspace.');
  }
}
