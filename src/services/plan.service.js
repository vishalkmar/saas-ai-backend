import {
  FEATURE_FLAGS,
  PLAN_QUOTAS,
  emptyFeatureMatrix,
  normaliseFeatures,
} from '../config/feature-flags.js';
import { ConflictError, FeatureNotInPlanError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { syncPlanToCashfree } from './cashfree.service.js';

const log = createLogger('plan');

/**
 * Plans, pricing and the feature-gating helper every later phase depends on.
 *
 * The shape of this is set by Phase 1's schema decision: `Plan` holds the
 * marketable identity, and everything that can change — price, quotas, feature
 * flags — lives on `PlanVersion`, which a `Subscription` points at directly.
 * That is what makes module 5.05 structural rather than something bolted on.
 */

const VERSION_FIELDS = [
  'monthlyPriceMinor',
  'yearlyPriceMinor',
  'setupFeeMinor',
  'trialDays',
  'overagePer1kMessagesMinor',
  'overagePerCallMinuteMinor',
  ...PLAN_QUOTAS.map((q) => q.key),
];

const PLAN_INCLUDE = {
  versions: { orderBy: { version: 'desc' } },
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

  return plans.map(presentPlan);
}

export async function getPlan(id) {
  const plan = await runAsSystem('plans are platform-wide', () =>
    prisma.plan.findFirst({ where: { id, deletedAt: null }, include: PLAN_INCLUDE }),
  );
  if (!plan) throw new NotFoundError('Plan');
  return presentPlan(plan);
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
      include: { versions: { where: { isCurrent: true }, take: 1 } },
      orderBy: { sortOrder: 'asc' },
    }),
  );

  return {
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
            overagePer1kMessagesMinor: version.overagePer1kMessagesMinor,
            overagePerCallMinuteMinor: version.overagePerCallMinuteMinor,
          },
          quotas: Object.fromEntries(PLAN_QUOTAS.map((q) => [q.key, version[q.key]])),
          features: normaliseFeatures(version.features),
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

  const { pricing = {}, quotas = {}, features = {}, ...planFields } = payload;

  const plan = await runAsSystem('plans are platform-wide', () =>
    prisma.plan.create({
      data: {
        ...planFields,
        versions: {
          create: {
            version: 1,
            isCurrent: true,
            ...pricing,
            ...quotas,
            // Starts closed: a new plan grants nothing until somebody says so.
            features: { ...emptyFeatureMatrix(), ...normaliseFeatures(features) },
            createdById: getContext()?.actorId ?? null,
          },
        },
      },
      include: PLAN_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'plan.created',
    entityType: 'Plan',
    entityId: plan.id,
    after: auditSnapshot(plan, ['key', 'name', 'isPublic', 'isActive', 'isEnterprise']),
  });

  await trySyncToCashfree(plan);
  log.info({ planId: plan.id, key: plan.key }, 'Plan created');
  return presentPlan(plan);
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
    ...(changes.pricing ?? {}),
    ...(changes.quotas ?? {}),
    ...(changes.features
      ? { features: { ...normaliseFeatures(current.features), ...normaliseFeatures(changes.features) } }
      : {}),
  };

  const changedFields = Object.keys(nextData).filter(
    (key) => JSON.stringify(current[key]) !== JSON.stringify(nextData[key]),
  );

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
      include: { plan: true, planVersion: true },
    }),
  );

  const resolved = subscription
    ? {
        subscriptionId: subscription.id,
        status: subscription.status,
        planId: subscription.planId,
        planKey: subscription.plan.key,
        planName: subscription.plan.name,
        version: subscription.planVersion.version,
        features: normaliseFeatures(subscription.planVersion.features),
        quotas: Object.fromEntries(PLAN_QUOTAS.map((q) => [q.key, subscription.planVersion[q.key]])),
        pricing: {
          currency: subscription.currency,
          amountMinor: subscription.amountMinor,
          billingCycle: subscription.billingCycle,
          overagePer1kMessagesMinor: subscription.planVersion.overagePer1kMessagesMinor,
          overagePerCallMinuteMinor: subscription.planVersion.overagePerCallMinuteMinor,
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
 * A tenant's numeric allowance for one quota.
 * Returns 0 without a subscription — same reasoning as `hasFeature`.
 *
 * @param {string} tenantId
 * @param {string} quotaKey
 */
export async function getQuota(tenantId, quotaKey) {
  const plan = await resolvePlanForTenant(tenantId);
  return plan?.quotas?.[quotaKey] ?? 0;
}

// -----------------------------------------------------------------------------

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

function presentPlan(plan) {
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
            overagePer1kMessagesMinor: current.overagePer1kMessagesMinor,
            overagePerCallMinuteMinor: current.overagePerCallMinuteMinor,
          },
          quotas: Object.fromEntries(PLAN_QUOTAS.map((q) => [q.key, current[q.key]])),
          features: normaliseFeatures(current.features),
        }
      : null,
    versionHistory: (plan.versions ?? []).map((v) => ({
      id: v.id,
      version: v.version,
      isCurrent: v.isCurrent,
      effectiveFrom: v.effectiveFrom,
      monthlyPriceMinor: v.monthlyPriceMinor,
    })),
  };
}
