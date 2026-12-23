import {
  FEATURE_FLAGS,
  PLAN_QUOTAS,
  emptyFeatureMatrix,
  normaliseFeatures,
} from '../config/feature-flags.js';
import { LEGACY_COLUMN_DEFAULTS, LEGACY_OVERAGE, LEGACY_QUOTA_KEYS, LIMITS, limitFor } from '../config/limits.js';
import { ConflictError, FeatureNotInPlanError, InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { syncPlanToCashfree } from './cashfree.service.js';
import { forgetEntitlements, limitsOfVersion } from './entitlement.service.js';

const log = createLogger('plan');

/**
 * Plans, pricing and the feature-gating helper every later phase depends on.
 *
 * The shape of this is set by Phase 1's schema decision: `Plan` holds the
 * marketable identity, and everything that can change — price, quotas, feature
 * flags — lives on `PlanVersion`, which a `Subscription` points at directly.
 * That is what makes module 5.05 structural rather than something bolted on.
 */

const VERSION_FIELDS = ['monthlyPriceMinor', 'yearlyPriceMinor', 'setupFeeMinor', 'trialDays'];

/**
 * The old quota and overage fields (Phase 48.18: no longer columns). Still
 * accepted in `quotas` and `pricing`, and turned into limits.
 */
const LEGACY_FIELDS = [...PLAN_QUOTAS.map((q) => q.key), ...Object.values(LEGACY_OVERAGE).map((o) => o.priceColumn)];
const pickLegacy = (fields = {}) => Object.fromEntries(Object.entries(fields ?? {}).filter(([key]) => LEGACY_FIELDS.includes(key)));
const withoutLegacy = (fields = {}) => Object.fromEntries(Object.entries(fields ?? {}).filter(([key]) => !LEGACY_FIELDS.includes(key)));

const PLAN_INCLUDE = {
  versions: { orderBy: { version: 'desc' }, include: { limits: true } },
};

// -----------------------------------------------------------------------------
// Read
// -----------------------------------------------------------------------------

export async function listPlans({ includeInactive = false } = {}) {
  const plans = await runAsSystem('plans are platform-wide', () =>
    prisma.plan.findMany({
      where: { deletedAt: null, ...(includeInactive ? {} : { isActive: true }) },
      include: PLAN_INCLUDE,
      orderBy: { sortOrder: 'asc' },
    }),
  );

  const stats = await planStats(plans.map((plan) => plan.id));
  return plans.map((plan) => presentPlan(plan, stats.get(plan.id)));
}

export async function getPlan(id) {
  const plan = await runAsSystem('plans are platform-wide', () =>
    prisma.plan.findFirst({ where: { id, deletedAt: null }, include: PLAN_INCLUDE }),
  );
  if (!plan) throw new NotFoundError('Plan');
  const stats = (await planStats([plan.id])).get(plan.id);
  return { ...presentPlan(plan, stats), versions: await versionChanges(plan.versions, stats) };
}

const LIVE_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'];

/** Subscribers and monthly revenue per plan, and subscribers per version (Phase 48.6). */
async function planStats(planIds) {
  const rows = await runAsSystem('plan subscribers', () =>
    prisma.subscription.groupBy({
      by: ['planId', 'planVersionId', 'billingCycle'],
      where: { planId: { in: planIds }, status: { in: LIVE_STATUSES } },
      _count: { _all: true },
      _sum: { amountMinor: true },
    }),
  );
  const stats = new Map();
  for (const row of rows) {
    const entry = stats.get(row.planId) ?? { subscribers: 0, mrrMinor: 0, byVersion: {} };
    entry.subscribers += row._count._all;
    const amount = row._sum.amountMinor ?? 0;
    entry.mrrMinor += row.billingCycle === 'YEARLY' ? Math.round(amount / 12) : amount;
    entry.byVersion[row.planVersionId] = (entry.byVersion[row.planVersionId] ?? 0) + row._count._all;
    stats.set(row.planId, entry);
  }
  return stats;
}

const PRICE_LABELS = {
  monthlyPriceMinor: 'Monthly price',
  yearlyPriceMinor: 'Yearly price',
  setupFeeMinor: 'Setup fee',
  trialDays: 'Trial days',
};

/**
 * Every version, newest first, with what changed from the one before it, who
 * made it and how many workspaces are on it (Phase 48.6).
 */
async function versionChanges(versions, stats) {
  const authorIds = [...new Set(versions.map((version) => version.createdById).filter(Boolean))];
  const authors = authorIds.length
    ? await runAsSystem('plan version authors', () =>
        prisma.adminStaff.findMany({ where: { id: { in: authorIds } }, select: { id: true, firstName: true, lastName: true } }),
      )
    : [];
  const authorName = new Map(authors.map((staff) => [staff.id, `${staff.firstName} ${staff.lastName}`.trim()]));
  const ordered = [...versions].sort((a, b) => a.version - b.version);

  return ordered
    .map((version, index) => {
      const before = ordered[index - 1];
      const changes = [];
      if (before) {
        for (const [field, label] of Object.entries(PRICE_LABELS)) {
          if (before[field] !== version[field]) changes.push({ field, label, before: before[field], after: version[field] });
        }
        const was = limitsOfVersion(before);
        const now = limitsOfVersion(version);
        for (const key of Object.keys(now)) {
          const a = describeLimit(was[key]);
          const b = describeLimit(now[key]);
          if (a !== b) changes.push({ field: `limits.${key}`, label: limitFor(key).label, before: a, after: b });
        }
        const featuresBefore = normaliseFeatures(before.features);
        const featuresNow = normaliseFeatures(version.features);
        for (const key of Object.keys(featuresNow)) {
          if (featuresBefore[key] !== featuresNow[key]) {
            changes.push({ field: `features.${key}`, label: key, before: featuresBefore[key], after: featuresNow[key] });
          }
        }
      }
      return {
        id: version.id,
        version: version.version,
        isCurrent: version.isCurrent,
        effectiveFrom: version.effectiveFrom,
        createdAt: version.createdAt,
        author: version.createdById ? (authorName.get(version.createdById) ?? 'Former staff member') : 'System',
        subscribers: stats?.byVersion?.[version.id] ?? 0,
        changes,
      };
    })
    .reverse();
}

function describeLimit(limit) {
  if (!limit) return '—';
  if (limit.unlimited) return 'Unlimited';
  const billed = limit.mode === 'OVERAGE' ? ` (then ${limit.overagePriceMinor} per ${limit.overageUnit})` : limit.mode === 'SOFT' ? ' (warn only)' : '';
  return `${limit.value}${billed}`;
}

/**
 * The public pricing/comparison table (module 5.06).
 *
 * Marketing and the Admin config read the **same** source, so the pricing page
 * cannot advertise a feature the plan does not actually grant. Only public,
 * active plans appear, and only their current version — a prospect must never
 * see a superseded price.
 */
export async function getComparisonTable() {
  const plans = await runAsSystem('the pricing page is public', () =>
    prisma.plan.findMany({
      where: { deletedAt: null, isActive: true, isPublic: true },
      include: { versions: { where: { isCurrent: true }, take: 1, include: { limits: true } } },
      orderBy: { sortOrder: 'asc' },
    }),
  );

  return {
    // Phase 48.7: every limit, in the catalogue's order and words.
    limits: LIMITS.map(({ key, label, unit, kind, group, help }) => ({ key, label, unit, kind, group, help })),
    // The feature rows come from the registry, not from whatever keys happen to
    // be present in the data, so the table has a stable row order and a flag
    // nobody has enabled yet still shows as a column of crosses.
    features: FEATURE_FLAGS.map(({ key, label, description, group }) => ({
      key,
      label,
      description,
      group,
    })),
    quotas: PLAN_QUOTAS.map(({ key, label, unit }) => ({ key, label, unit })),
    plans: plans
      .filter((plan) => plan.versions[0])
      .map((plan) => {
        const version = plan.versions[0];
        return {
          id: plan.id,
          key: plan.key,
          name: plan.name,
          description: plan.description,
          isEnterprise: plan.isEnterprise,
          currency: plan.currency,
          pricing: {
            monthlyPriceMinor: version.monthlyPriceMinor,
            yearlyPriceMinor: version.yearlyPriceMinor,
            setupFeeMinor: version.setupFeeMinor,
            trialDays: version.trialDays,
            overagePer1kMessagesMinor: versionColumns(version).overagePer1kMessagesMinor,
            overagePerCallMinuteMinor: versionColumns(version).overagePerCallMinuteMinor,
          },
          quotas: versionColumns(version).quotas,
          features: normaliseFeatures(version.features),
          isFree: !plan.isEnterprise && version.monthlyPriceMinor === 0 && version.yearlyPriceMinor === 0,
          limits: Object.fromEntries(
            Object.entries(limitsOfVersion(version)).map(([key, limit]) => [
              key,
              {
                value: limit.value,
                unlimited: limit.unlimited,
                mode: limit.mode,
                overagePriceMinor: limit.overagePriceMinor,
                overageUnit: limit.overageUnit,
              },
            ]),
          ),
        };
      }),
  };
}

// -----------------------------------------------------------------------------
// Write (modules 5.01, 5.02, 5.03, 5.04)
// -----------------------------------------------------------------------------

/** Create a plan and its version 1 together — a plan without pricing is unusable. */
export async function createPlan(payload) {
  const existing = await runAsSystem('check the plan key', () =>
    prisma.plan.findUnique({ where: { key: payload.key } }),
  );
  if (existing) throw new ConflictError(`A plan with the key "${payload.key}" already exists.`);

  const { pricing = {}, quotas = {}, features = {}, limits = [], ...planFields } = payload;
  // Old-style quota and overage fields become limits; `limits` then wins.
  const legacyInput = { ...LEGACY_COLUMN_DEFAULTS, ...pickLegacy(pricing), ...pickLegacy(quotas) };
  const firstLimits = mergeLimits(limitsOfVersion(legacyInput), { limits });
  assertSaneTerms(pricing, firstLimits);

  const plan = await runAsSystem('plans are platform-wide', () =>
    prisma.plan.create({
      data: {
        ...planFields,
        versions: {
          create: {
            version: 1,
            isCurrent: true,
            ...withoutLegacy(pricing),
            // Starts closed: a new plan grants nothing until somebody says so.
            features: { ...emptyFeatureMatrix(), ...normaliseFeatures(features) },
            createdById: getContext()?.actorId ?? null,
          },
        },
      },
      include: PLAN_INCLUDE,
    }),
  );

  // Phase 48.4: the new version's limits, as rows (from its columns, then `limits`).
  const first = plan.versions[0];
  await writeVersionLimits(first.id, firstLimits);
  forgetEntitlements();

  await recordAudit({
    action: 'plan.created',
    entityType: 'Plan',
    entityId: plan.id,
    after: auditSnapshot(plan, ['key', 'name', 'isPublic', 'isActive', 'isEnterprise']),
  });

  await trySyncToCashfree(plan);
  log.info({ planId: plan.id, key: plan.key }, 'Plan created');
  // Read back: the limits rows were written after the plan.
  return getPlan(plan.id);
}

/**
 * Edit the plan's *identity* — name, description, visibility, ordering.
 *
 * These are cosmetic and shared across every version, so they update in place.
 * Nothing here changes what a subscriber is entitled to or charged.
 */
export async function updatePlan(id, patch) {
  const before = await requirePlan(id);

  const plan = await runAsSystem('plans are platform-wide', () =>
    prisma.plan.update({ where: { id }, data: patch, include: PLAN_INCLUDE }),
  );

  await recordAudit({
    action: 'plan.updated',
    entityType: 'Plan',
    entityId: id,
    before: auditSnapshot(before, ['name', 'description', 'isPublic', 'isActive', 'sortOrder']),
    after: auditSnapshot(plan, ['name', 'description', 'isPublic', 'isActive', 'sortOrder']),
  });

  return presentPlan(plan);
}

/**
 * Change pricing, quotas or features (module 5.05 — the important one).
 *
 * The rule: **if anybody is subscribed to the current version, a new version is
 * created.** Otherwise the current version is edited in place.
 *
 * Both halves matter. Creating a version for every keystroke while a plan is
 * still being drafted would bury the real history in noise; editing in place
 * once somebody is subscribed would retroactively change what they agreed to
 * and what their invoices can be explained against.
 *
 * @param {string} planId
 * @param {object} changes  { pricing?, quotas?, features? }
 */
export async function updatePlanPricing(planId, changes) {
  const plan = await requirePlan(planId);

  const current = await runAsSystem('load the current plan version', () =>
    prisma.planVersion.findFirst({ where: { planId, isCurrent: true } }),
  );
  if (!current) throw new InvalidStateError('This plan has no current pricing version.');

  const subscriberCount = await runAsSystem('count subscribers on this version', () =>
    prisma.subscription.count({
      where: { planVersionId: current.id, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
    }),
  );

  const nextData = {
    ...withoutLegacy(changes.pricing),
    ...(changes.features
      ? { features: { ...normaliseFeatures(current.features), ...normaliseFeatures(changes.features) } }
      : {}),
  };

  const changedFields = Object.keys(nextData).filter(
    (key) => JSON.stringify(current[key]) !== JSON.stringify(nextData[key]),
  );

  // Phase 48.4: limits are part of a version too.
  const currentWithLimits = await runAsSystem('load current limits', () =>
    prisma.planVersion.findUnique({ where: { id: current.id }, include: { limits: true } }),
  );
  const nextLimits = mergeLimits(limitsOfVersion(currentWithLimits), {
    quotas: { ...pickLegacy(changes.pricing), ...pickLegacy(changes.quotas) },
    limits: changes.limits,
  });
  const limitsChanged =
    JSON.stringify(limitRows(nextLimits)) !== JSON.stringify(limitRows(limitsOfVersion(currentWithLimits)));
  if (limitsChanged) changedFields.push('limits');
  assertSaneTerms({ ...pickVersionFields(current), ...withoutLegacy(changes.pricing) }, nextLimits);

  if (changedFields.length === 0) return presentPlan(plan);

  let version;

  if (subscriberCount > 0) {
    version = await runAsSystem('create a new plan version', async () => {
      await prisma.planVersion.updateMany({ where: { planId }, data: { isCurrent: false } });

      const latest = await prisma.planVersion.findFirst({
        where: { planId },
        orderBy: { version: 'desc' },
      });

      return prisma.planVersion.create({
        data: {
          planId,
          version: (latest?.version ?? 0) + 1,
          isCurrent: true,
          effectiveFrom: new Date(),
          createdById: getContext()?.actorId ?? null,
          // Everything not being changed carries forward from the old version.
          ...pickVersionFields(current),
          features: normaliseFeatures(current.features),
          ...nextData,
        },
      });
    });

    log.info(
      { planId, newVersion: version.version, subscriberCount, changedFields },
      'Plan edited with live subscribers — new version created',
    );
  } else {
    version = await runAsSystem('edit the draft plan version in place', () =>
      prisma.planVersion.update({ where: { id: current.id }, data: nextData }),
    );
  }

  // Phase 48.4: the version's limits — carried forward, then changed.
  await writeVersionLimits(version.id, nextLimits);
  forgetEntitlements();

  await recordAudit({
    action: subscriberCount > 0 ? 'plan.version_created' : 'plan.pricing_updated',
    entityType: 'PlanVersion',
    entityId: version.id,
    before: auditSnapshot(current, [...VERSION_FIELDS, 'features', 'version']),
    after: auditSnapshot(version, [...VERSION_FIELDS, 'features', 'version']),
    reason:
      subscriberCount > 0
        ? `${subscriberCount} live subscription(s) on v${current.version} — they keep the old terms`
        : null,
  });

  await trySyncToCashfree({ ...plan, versions: [version] });

  return getPlan(planId);
}

/**
 * Retire a plan.
 *
 * Soft-deleted, never removed: invoices, contracts and subscriptions reference
 * it, and a plan nobody can look up makes historical revenue unreadable.
 * Existing subscribers are untouched — they keep the plan version they are on.
 */
export async function archivePlan(id, reason) {
  const plan = await requirePlan(id);

  const liveSubscribers = await runAsSystem('count live subscribers', () =>
    prisma.subscription.count({
      where: { planId: id, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
    }),
  );

  await runAsSystem('archive a plan', () =>
    prisma.plan.update({
      where: { id },
      data: { isActive: false, isPublic: false, deletedAt: new Date() },
    }),
  );

  await recordAudit({
    action: 'plan.archived',
    entityType: 'Plan',
    entityId: id,
    before: auditSnapshot(plan, ['key', 'name', 'isActive', 'isPublic']),
    after: { liveSubscribersRetained: liveSubscribers },
    reason,
  });

  log.info({ planId: id, liveSubscribers }, 'Plan archived');
  return { archived: true, liveSubscribersRetained: liveSubscribers };
}

// -----------------------------------------------------------------------------
// Feature gating (module 5.09)
// -----------------------------------------------------------------------------

/**
 * Resolve the plan terms a tenant is actually on.
 *
 * Read through the **subscription's own `planVersionId`**, never through the
 * plan's current version — that is the whole point of versioning. A tenant who
 * signed up on v1 is entitled to v1's features even after v3 exists.
 *
 * Memoised **per request** rather than in a TTL cache. A request can check a
 * dozen flags and should not make a dozen queries, but caching authorisation
 * data across requests means a downgrade keeps granting access for as long as
 * the TTL — a stale-permission bug waiting to happen.
 *
 * @param {string} tenantId
 * @returns {Promise<{planKey: string, version: number, features: Record<string, boolean>, quotas: Record<string, number>, pricing: object}|null>}
 */
export async function resolvePlanForTenant(tenantId) {
  const context = getContext();

  // Background jobs and queue workers run without a request context. They get
  // a fresh read every time, which is correct — a long-running job must not
  // hold a plan snapshot taken at start-up.
  if (context) {
    context.planMemo ??= new Map();
    if (context.planMemo.has(tenantId)) return context.planMemo.get(tenantId);
  }

  const subscription = await runAsSystem('resolve a tenant’s plan entitlements', () =>
    prisma.subscription.findFirst({
      where: {
        tenantId,
        status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] },
      },
      orderBy: { createdAt: 'desc' },
      include: { plan: true, planVersion: { include: { limits: true } } },
    }),
  );

  const columns = subscription ? versionColumns(subscription.planVersion) : null;
  const resolved = subscription
    ? {
        subscriptionId: subscription.id,
        status: subscription.status,
        planId: subscription.planId,
        planKey: subscription.plan.key,
        planName: subscription.plan.name,
        version: subscription.planVersion.version,
        features: normaliseFeatures(subscription.planVersion.features),
        quotas: columns.quotas,
        // The version's limit rows, for readers that need modes and prices (48.18).
        versionLimits: subscription.planVersion.limits.map((row) => ({
          key: row.key,
          value: Number(row.value),
          unlimited: row.unlimited,
          mode: row.mode,
          overageUnit: Number(row.overageUnit),
          overagePriceMinor: row.overagePriceMinor,
          alertPercents: row.alertPercents,
        })),
        pricing: {
          currency: subscription.currency,
          amountMinor: subscription.amountMinor,
          billingCycle: subscription.billingCycle,
          overagePer1kMessagesMinor: columns.overagePer1kMessagesMinor,
          overagePerCallMinuteMinor: columns.overagePerCallMinuteMinor,
        },
        // The billing period quotas reset on (Phase 29 counts usage against it).
        period: { start: subscription.currentPeriodStart, end: subscription.currentPeriodEnd },
      }
    : null;

  context?.planMemo?.set(tenantId, resolved);
  return resolved;
}

/**
 * The helper every later phase gates on.
 *
 * A tenant with **no active subscription has no features at all** — not the
 * defaults of some plan. A suspended or churned account must lose capability,
 * and defaulting to anything else would keep a non-paying customer working.
 *
 * @param {string} tenantId
 * @param {string} featureKey
 * @returns {Promise<boolean>}
 */
export async function hasFeature(tenantId, featureKey) {
  const plan = await resolvePlanForTenant(tenantId);
  return plan?.features?.[featureKey] === true;
}

/**
 * Throwing variant, for use at the top of a route or service that a plan gates.
 * Raises `402 FEATURE_NOT_IN_PLAN` — deliberately distinct from `403` so the UI
 * can offer an upgrade rather than an access-denied dead end.
 */
export async function assertFeature(tenantId, featureKey) {
  if (!(await hasFeature(tenantId, featureKey))) throw new FeatureNotInPlanError(featureKey);
}

/**
 * A tenant's numeric allowance for one quota, as the old `PlanVersion` column
 * says it (0 without a subscription, 0 often meaning unlimited).
 *
 * @deprecated Phase 48.4: read limits with `getLimit` (`entitlement.service.js`),
 * which knows overrides, add-ons, the Free fallback and the difference between
 * none and unlimited. Kept for code and tests written against the columns.
 *
 * @param {string} tenantId
 * @param {string} quotaKey
 */
export async function getQuota(tenantId, quotaKey) {
  const plan = await resolvePlanForTenant(tenantId);
  return plan?.quotas?.[quotaKey] ?? 0;
}

// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
//  Limits (Phase 48.4)
// -----------------------------------------------------------------------------

/**
 * A version's limits after a change: old quota fields (`quotas`) are translated
 * like the columns they set, then explicit `limits` entries win.
 */
function mergeLimits(base, { quotas = {}, limits = [] } = {}) {
  const next = Object.fromEntries(Object.entries(base).map(([key, limit]) => [key, { ...limit }]));
  for (const [column, value] of Object.entries(quotas ?? {})) {
    const key = LEGACY_QUOTA_KEYS[column];
    if (key) next[key] = { ...next[key], ...limitFor(key).fromColumn(value) };
  }
  // An old overage price sets the limit's billing past it.
  for (const [key, { priceColumn, unit }] of Object.entries(LEGACY_OVERAGE)) {
    if (!(priceColumn in (quotas ?? {})) || !next[key]) continue;
    const price = Math.max(0, Number(quotas[priceColumn]) || 0);
    next[key] = {
      ...next[key],
      overagePriceMinor: price,
      overageUnit: unit,
      mode: price > 0 ? 'OVERAGE' : next[key].mode === 'OVERAGE' ? 'HARD' : next[key].mode,
    };
  }
  for (const change of limits ?? []) {
    if (!next[change.key]) continue;
    // Giving a value is setting a limit, unless `unlimited` is said as well.
    const unlimited = change.unlimited ?? (change.value !== undefined ? false : next[change.key].unlimited);
    next[change.key] = { ...next[change.key], ...change, unlimited };
  }
  return next;
}

/** Limits as stored rows, in key order, comparable as JSON. */
function limitRows(limits) {
  return Object.entries(limits)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, limit]) => ({
      key,
      value: String(Math.max(0, Math.round(limit.value ?? 0))),
      unlimited: Boolean(limit.unlimited),
      mode: limit.mode ?? 'HARD',
      overageUnit: String(Math.max(1, Math.round(limit.overageUnit ?? 1))),
      overagePriceMinor: Math.max(0, Math.round(limit.overagePriceMinor ?? 0)),
      alertPercents: limit.alertPercents ?? [80, 100],
    }));
}

async function writeVersionLimits(planVersionId, limits) {
  const rows = limitRows(limits).map((row) => ({
    ...row,
    planVersionId,
    value: BigInt(row.value),
    overageUnit: BigInt(row.overageUnit),
  }));
  await runAsSystem('write plan limits', () =>
    prisma.$transaction([
      prisma.planLimit.deleteMany({ where: { planVersionId } }),
      prisma.planLimit.createMany({ data: rows }),
    ]),
  );
}

const MB = 1_048_576;
const COLUMN_UNLIMITED_MINUTES = 1_000_000_000;

/** The old quota and overage fields that express `limits` (for responses that still use those names). */
function legacyColumnsFor(limits) {
  const data = {};
  for (const [key, limit] of Object.entries(limits)) {
    const definition = limitFor(key);
    if (!definition?.legacyColumn) continue;
    if (key === 'call_minutes_per_period') {
      // 0 meant none here; "unlimited" is a number nobody reaches.
      data[definition.legacyColumn] = limit.unlimited ? COLUMN_UNLIMITED_MINUTES : Math.round(limit.value);
    } else if (key === 'storage_bytes') {
      data[definition.legacyColumn] = limit.unlimited ? 0 : Math.max(1, Math.ceil(limit.value / MB));
    } else {
      // 0 meant unlimited; a real zero is written as the smallest limit the column can say.
      data[definition.legacyColumn] = limit.unlimited ? 0 : Math.max(Math.round(limit.value), limit.value > 0 ? 1 : 0);
    }
  }
  for (const [key, { priceColumn }] of Object.entries(LEGACY_OVERAGE)) {
    const limit = limits[key];
    if (limit) data[priceColumn] = limit.mode === 'OVERAGE' ? Math.round(limit.overagePriceMinor ?? 0) : 0;
  }
  return data;
}

/**
 * A version's old quota and overage fields, worked out from its limits
 * (Phase 48.18). Every reader uses this instead of the columns, so the
 * columns are only written (kept in step for the release that drops them).
 *
 * @param {object} version  a PlanVersion, with `limits` loaded when it has rows
 */
export function versionColumns(version) {
  const columns = legacyColumnsFor(limitsOfVersion(version));
  return {
    quotas: Object.fromEntries(PLAN_QUOTAS.map((q) => [q.key, columns[q.key] ?? 0])),
    overagePer1kMessagesMinor: columns.overagePer1kMessagesMinor ?? 0,
    overagePerCallMinuteMinor: columns.overagePerCallMinuteMinor ?? 0,
  };
}

/**
 * Terms that make sense (Phase 48.6): a year costs no more than twelve months,
 * and a free plan never bills for going over — nobody on it agreed to a price.
 */
function assertSaneTerms(pricing, limits) {
  const monthly = pricing.monthlyPriceMinor ?? 0;
  const yearly = pricing.yearlyPriceMinor ?? 0;
  const problems = [];
  if (monthly > 0 && yearly > 12 * monthly) {
    problems.push({ field: 'pricing.yearlyPriceMinor', message: 'A year cannot cost more than twelve months.' });
  }
  if (monthly === 0 && yearly === 0) {
    for (const [key, limit] of Object.entries(limits)) {
      if (limit.mode === 'OVERAGE') {
        problems.push({ field: `limits.${key}`, message: `${limitFor(key).label}: a free plan cannot bill for going over.` });
      }
    }
  }
  if (problems.length) throw new ValidationError(problems, 'These plan terms do not add up.');
}

async function requirePlan(id) {
  const plan = await runAsSystem('load a plan', () =>
    prisma.plan.findFirst({ where: { id, deletedAt: null }, include: PLAN_INCLUDE }),
  );
  if (!plan) throw new NotFoundError('Plan');
  return plan;
}

function pickVersionFields(version) {
  return Object.fromEntries(VERSION_FIELDS.map((key) => [key, version[key]]));
}

/**
 * Cashfree sync must never block a plan edit — an outage at the gateway would
 * otherwise stop the business changing its own price list. Failures are logged
 * and the plan is marked out of sync for the Admin UI to surface.
 */
async function trySyncToCashfree(plan) {
  try {
    await syncPlanToCashfree(plan);
  } catch (error) {
    log.error({ err: error, planId: plan.id }, 'Cashfree plan sync failed — plan saved regardless');
  }
}

function presentPlan(plan, stats) {
  const current = plan.versions?.find((v) => v.isCurrent) ?? plan.versions?.[0] ?? null;

  return {
    id: plan.id,
    key: plan.key,
    name: plan.name,
    description: plan.description,
    currency: plan.currency,
    isPublic: plan.isPublic,
    isActive: plan.isActive,
    isEnterprise: plan.isEnterprise,
    sortOrder: plan.sortOrder,
    createdAt: plan.createdAt,
    subscribers: stats?.subscribers ?? 0,
    mrrMinor: stats?.mrrMinor ?? 0,
    currentVersion: current
      ? {
          id: current.id,
          version: current.version,
          effectiveFrom: current.effectiveFrom,
          pricing: {
            monthlyPriceMinor: current.monthlyPriceMinor,
            yearlyPriceMinor: current.yearlyPriceMinor,
            setupFeeMinor: current.setupFeeMinor,
            trialDays: current.trialDays,
            overagePer1kMessagesMinor: versionColumns(current).overagePer1kMessagesMinor,
            overagePerCallMinuteMinor: versionColumns(current).overagePerCallMinuteMinor,
          },
          quotas: versionColumns(current).quotas,
          features: normaliseFeatures(current.features),
          // Phase 48.4: every limit, from rows or translated from the columns.
          limits: Object.entries(limitsOfVersion(current)).map(([key, limit]) => ({
            key,
            label: limitFor(key).label,
            unit: limitFor(key).unit,
            group: limitFor(key).group,
            value: limit.value,
            unlimited: limit.unlimited,
            mode: limit.mode,
            overageUnit: limit.overageUnit,
            overagePriceMinor: limit.overagePriceMinor,
            alertPercents: limit.alertPercents,
          })),
        }
      : null,
    versionHistory: (plan.versions ?? []).map((v) => ({
      id: v.id,
      version: v.version,
      isCurrent: v.isCurrent,
      effectiveFrom: v.effectiveFrom,
      monthlyPriceMinor: v.monthlyPriceMinor,
      subscribers: stats?.byVersion?.[v.id] ?? 0,
    })),
  };
}
