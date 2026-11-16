import { getContext, runWithContext } from '../lib/request-context.js';
import { recordAudit } from '../services/audit.service.js';

/**
 * Audit an admin action at the route, for actions with no service of their
 * own to do it (module 30.10).
 *
 * Most audit entries are written by the service that does the work, where the
 * before/after is known. A handful of admin routes have no such place: running
 * a billing job by hand, changing who is notified of what, suppressing an
 * address. The Phase 30 coverage review found those writing nothing — so a
 * member of staff could raise every due invoice early, and the only trace was
 * the invoices.
 *
 * Written only once the response has succeeded: a refused or failed attempt is
 * not an action that happened (failed logins, which are, are audited by the
 * auth service).
 *
 * @param {string} action
 * @param {object} [options]
 * @param {string} [options.entityType]
 * @param {(req: import('express').Request) => string|null} [options.entityId]
 * @param {(req: import('express').Request) => object|undefined} [options.after]
 */
export function auditAction(action, { entityType = 'Admin', entityId, after } = {}) {
  return (req, res, next) => {
    // The request context does not reliably follow a `finish` listener, so it
    // is captured here and restored for the write.
    const context = getContext();

    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      void runWithContext(context ?? {}, () =>
        recordAudit({
          action,
          entityType,
          entityId: entityId?.(req) ?? null,
          after: after?.(req),
        }),
      );
    });

    next();
  };
}

/** The job a `/jobs/<name>` route runs, for the audit entry. */
export const jobName = (req) => req.params.name ?? req.path.split('/jobs/')[1]?.split('/')[0] ?? null;
