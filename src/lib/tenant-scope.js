import { AsyncLocalStorage } from 'node:async_hooks';

import { TenantIsolationError } from './errors.js';
import { createLogger } from './logger.js';
import { getContext, getTenantId } from './request-context.js';

const log = createLogger('tenant-scope');

/**
 * Every Prisma model whose rows belong to exactly one tenant.
 *
 * This list is the security boundary of the whole platform: if a tenant-scoped
 * model is missing from it, queries against that model run **unfiltered**. A
 * test in tests/unit/tenant-scope.test.js asserts that every model carrying a
 * `tenantId` field appears here, so the list cannot silently drift as the
 * schema grows.
 */
export const TENANT_SCOPED_MODELS = new Set([
  'TenantUser',
  'Agent',
  'SystemPromptConfig',
  'DataSource',
  'DataSync',
  'KnowledgeDatabase',
  'IngestionJob',
  'KnowledgeChunk',
  'Integration',
  'ApiKey',
  'Conversation',
  'Message',
  'UsageRecord',
  'UsageRollup',
  'UsageRollupHourly',
  'StorageObject',
  'StorageSnapshot',
  'TenantLimitOverride',
  'TenantAddOn',
  'UsageCounter',
  'CheckoutSession',
  'ApiRequestLog',
  'Alarm',
  'AlarmEvent',
  'QuotaRequest',
  'Report',
  'Subscription',
  'Invoice',
  'Payment',
  'TenantCredit',
  'SupportTicket',
  'WebhookEndpoint',
  // Phase 38 — bots, their runs, and notes on a conversation.
  'Bot',
  'BotSession',
  'ConversationNote',
  // 2026-11-18 — answers the workspace wrote, and the APIs the agent may read.
  'TrainedAnswer',
  'LiveApi',
  // 2026-12-21: the calling agent, its campaigns, calls and do-not-call list.
  'CallingAgent',
  'CallCampaign',
  'PhoneCall',
  'DoNotCall',
  /*
   * A customer's record of what the agent read from their own database. Scoped
   * like any other tenant data — the opposite of `ProcessedWebhook` below,
   * which is a platform-wide idempotency key rather than anybody's data.
   */
  'DatabaseQueryLog',
]);

/**
 * Models that *may* carry a tenantId but are legitimately queried across
 * tenants by the Admin portal (a contract exists before its tenant does; audit
 * and email logs are read platform-wide). These are never auto-filtered — the
 * admin route layer is responsible for scoping them, and every such route is
 * behind an AdminStaff role check.
 */
export const ADMIN_WIDE_MODELS = new Set([
  // Phase 41: the public website's settings; one row, no tenant.
  'SiteConfig',
  // Phase 48.3: stored files no record accounts for; staff review them across workspaces.
  'StorageOrphan',
  // Phase 48.7: a website sign-up exists before its workspace does.
  'PendingSignup',
  'Contract',
  'AuditLog',
  'EmailLog',
  'Notification',
  'NotificationEvent',
  /*
   * `ProcessedWebhook` carries a tenantId for diagnostics, but its uniqueness is
   * deliberately **global**: a provider's message id identifies one delivery
   * across the whole platform, and a per-tenant claim would let the same
   * delivery be acted on twice if it were ever attributed to two workspaces.
   *
   * It is also written on a webhook path, where no tenant context exists yet —
   * the claim happens before the work that would establish one. Nothing reads it
   * to answer a customer's question; it exists only to say "already handled".
   */
  'ProcessedWebhook',
  /*
   * `Role` carries a tenantId only for a workspace's own custom roles (Phase
   * 40.6); built-in and admin roles have none, so it cannot be auto-scoped.
   * tenant-role.service.js names the tenant in every query instead, and the
   * HTTP isolation suite attacks the /tenant/roles/:id routes.
   */
  'Role',
]);

const systemScope = new AsyncLocalStorage();

/**
 * Run `fn` with tenant filtering disabled.
 *
 * Legitimate uses are narrow and each should say why at the call site:
 *   - background jobs that sweep all tenants (billing renewals, rollups)
 *   - the Admin portal reading across tenants behind a role check
 *   - the auth layer, which must find a user *before* a tenant is known
 *   - seeds and tests
 *
 * The callback is awaited **inside** the scope, so the natural spelling —
 * `runAsSystem('reason', () => prisma.user.findMany())` — is correct. A Prisma
 * promise is lazy: it does not execute until awaited, so returning one to be
 * awaited by the caller would run the query after the scope had already closed,
 * and it would be rejected as unscoped. Awaiting here removes that trap
 * entirely rather than leaving every call site to remember it.
 *
 * @template T
 * @param {string} reason audit trail for why the escape hatch was used
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export function runAsSystem(reason, fn) {
  return systemScope.run({ reason }, async () => fn());
}

export function isSystemScope() {
  return systemScope.getStore() !== undefined;
}

/**
 * Resolve the tenant a query must be pinned to, or throw.
 * @param {string} model
 */
function requireTenantId(model, operation) {
  const tenantId = getTenantId();
  if (!tenantId) {
    const ctx = getContext();
    log.error(
      { model, operation, requestId: ctx?.requestId, actorType: ctx?.actorType },
      'Blocked an unscoped query against a tenant-scoped model',
    );
    throw new TenantIsolationError(
      `Query on ${model}.${operation} attempted without a tenant scope. ` +
        'Wrap deliberate cross-tenant access in runAsSystem("reason", fn).',
      { model, operation },
    );
  }
  return tenantId;
}

/**
 * Merge a tenant filter into a Prisma `where`, refusing to *widen* an existing
 * one. If a caller already pinned a different tenant, that is a bug or an
 * attack; either way it must not silently succeed.
 */
function mergeTenantFilter(where, field, tenantId, model, operation) {
  const existing = where?.[field];
  if (existing !== undefined && existing !== tenantId) {
    log.error({ model, operation, existing, tenantId }, 'Cross-tenant query blocked');
    throw new TenantIsolationError(
      `Query on ${model}.${operation} tried to read tenant ${String(existing)} ` +
        `while scoped to tenant ${tenantId}.`,
      { model, operation },
    );
  }
  return { ...(where ?? {}), [field]: tenantId };
}

/**
 * The write-side counterpart to `mergeTenantFilter`.
 *
 * A create that explicitly names a different tenant is never legitimate. The
 * tempting shortcut is to overwrite it with the caller's tenant — the row does
 * land in the right place — but that turns an attempted cross-tenant write into
 * a silent success, which is precisely the signal a leak investigation needs.
 * Reads already refuse a mismatch; writes must refuse it identically.
 */
function mergeTenantData(data, field, tenantId, model, operation) {
  const existing = data?.[field];
  if (existing !== undefined && existing !== tenantId) {
    log.error({ model, operation, existing, tenantId }, 'Cross-tenant write blocked');
    throw new TenantIsolationError(
      `Write on ${model}.${operation} tried to place a row in tenant ${String(existing)} ` +
        `while scoped to tenant ${tenantId}.`,
      { model, operation },
    );
  }
  return { ...(data ?? {}), [field]: tenantId };
}

const READ_MANY = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy']);
const WRITE_WITH_WHERE = new Set(['update', 'updateMany', 'delete', 'deleteMany']);
const FIND_UNIQUE = new Set(['findUnique', 'findUniqueOrThrow']);

/**
 * Prisma Client extension enforcing row-level tenant isolation.
 *
 * The rule is deny-by-default: any operation on a tenant-scoped model outside a
 * `runAsSystem` block *must* have a tenant in the request context, and the
 * tenant filter is injected by this layer rather than trusted from the caller.
 *
 * `findUnique` is the one case that cannot be filtered up front — a unique
 * `where` takes only unique fields — so it is checked after the read and the
 * row is dropped if it belongs to someone else.
 *
 * ## One constraint worth knowing
 *
 * A Prisma promise is lazy: the code below runs when the promise is *awaited*,
 * not when the query is built. So the tenant must still be in context at the
 * point of `await`. Request handlers get this for free — `requestContext`
 * middleware wraps the entire handler chain — but code that builds a query in
 * one scope and awaits it in another loses the tenant. That case fails closed
 * with a TenantIsolationError rather than running unfiltered, which is the
 * direction this has to fail in.
 */
export function tenantIsolationExtension(prisma) {
  return prisma.$extends({
    name: 'tenant-isolation',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (isSystemScope()) return query(args);

          const isTenantModel = TENANT_SCOPED_MODELS.has(model);
          const isTenantRoot = model === 'Tenant';
          if (!isTenantModel && !isTenantRoot) return query(args);

          // On the Tenant table itself the tenant key is the primary key.
          const field = isTenantRoot ? 'id' : 'tenantId';
          const tenantId = requireTenantId(model, operation);

          if (READ_MANY.has(operation) || WRITE_WITH_WHERE.has(operation)) {
            return query({
              ...args,
              where: mergeTenantFilter(args?.where, field, tenantId, model, operation),
            });
          }

          if (operation === 'create') {
            return query({ ...args, data: mergeTenantData(args?.data, field, tenantId, model, operation) });
          }

          if (operation === 'createMany' || operation === 'createManyAndReturn') {
            const rows = Array.isArray(args.data) ? args.data : [args.data];
            return query({
              ...args,
              data: rows.map((row) => mergeTenantData(row, field, tenantId, model, operation)),
            });
          }

          if (operation === 'upsert') {
            return query({
              ...args,
              where: mergeTenantFilter(args?.where, field, tenantId, model, operation),
              create: mergeTenantData(args?.create, field, tenantId, model, operation),
            });
          }

          if (FIND_UNIQUE.has(operation)) {
            /*
             * Security phase: a `select` without the tenant column used to skip
             * this check (`row[field]` was undefined), so another tenant's row
             * came back. The column is now always selected, checked, and then
             * removed again if the caller did not ask for it.
             */
            const added = Boolean(args?.select) && !args.select[field];
            const row = await query(added ? { ...args, select: { ...args.select, [field]: true } } : args);
            if (row && row[field] !== tenantId) {
              log.error({ model, operation }, 'findUnique returned another tenant’s row — dropped');
              if (operation === 'findUniqueOrThrow') {
                throw new TenantIsolationError(`${model} does not belong to the current tenant.`, { model });
              }
              return null;
            }
            if (row && added) delete row[field];
            return row;
          }

          return query(args);
        },
      },
    },
  });
}

/**
 * Defence in depth for rows that arrived from somewhere other than Prisma
 * (a webhook payload, a cache, a job argument). Call before acting on them.
 *
 * @param {{tenantId?: string}|null} row
 * @param {string} [label]
 */
export function assertBelongsToCurrentTenant(row, label = 'record') {
  if (!row) return row;
  const tenantId = getTenantId();
  if (!tenantId || row.tenantId !== tenantId) {
    throw new TenantIsolationError(`The ${label} does not belong to the current tenant.`);
  }
  return row;
}
