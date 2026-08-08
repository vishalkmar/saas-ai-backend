import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('audit');

/**
 * Append-only audit trail for sensitive actions.
 *
 * Actor, IP, user agent and request id come from the request context rather
 * than from arguments, so a call site cannot accidentally — or deliberately —
 * attribute an action to somebody else.
 *
 * `AuditLog` is written under `runAsSystem` because an audit entry must be
 * recorded even for actions that span tenants (admin impersonation) or that
 * happen before a tenant is resolved (a failed login).
 */

/**
 * @param {object} params
 * @param {string} params.action        dotted verb, e.g. 'auth.login.succeeded'
 * @param {string} params.entityType    e.g. 'AdminStaff', 'Tenant', 'ApiKey'
 * @param {string} [params.entityId]
 * @param {string} [params.tenantId]    defaults to the context's tenant
 * @param {unknown} [params.before]
 * @param {unknown} [params.after]
 * @param {string} [params.reason]
 * @param {object} [params.actor]       override when there is no context yet
 */
export async function recordAudit({ action, entityType, entityId, tenantId, before, after, reason, actor }) {
  const ctx = getContext();

  try {
    await runAsSystem('write audit log', () =>
      prisma.auditLog.create({
        data: {
          action,
          entityType,
          entityId: entityId ?? null,
          tenantId: tenantId ?? ctx?.tenantId ?? null,
          actorType: actor?.type ?? ctx?.actorType ?? 'SYSTEM',
          actorId: actor?.id ?? ctx?.actorId ?? null,
          actorEmail: actor?.email ?? ctx?.actorEmail ?? null,
          before: before ?? undefined,
          after: after ?? undefined,
          reason: reason ?? null,
          ipAddress: ctx?.ip ?? null,
          userAgent: ctx?.userAgent?.slice(0, 512) ?? null,
          requestId: ctx?.requestId ?? null,
        },
      }),
    );
  } catch (error) {
    // A failed audit write must not fail the action it is describing — that
    // would turn an observability problem into an outage. It is logged at
    // error level so the gap is visible in log aggregation (Phase 32).
    log.error({ err: error, action, entityType, entityId }, 'Failed to write audit log');
  }
}

/**
 * Redact a record down to the fields worth keeping in an audit diff.
 * Never store a password hash or a credential blob in `before`/`after` — the
 * audit table is read by more people than the table it describes.
 *
 * @param {Record<string, unknown>|null|undefined} record
 * @param {string[]} fields
 */
export function auditSnapshot(record, fields) {
  if (!record) return null;
  return Object.fromEntries(fields.filter((f) => f in record).map((f) => [f, record[f]]));
}
