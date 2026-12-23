import { FREE_FALLBACK, FREE_PLAN_KEY, LEGACY_COLUMN_DEFAULTS, LEGACY_OVERAGE, LEGACY_QUOTA_KEYS, LIMITS, limitFor } from '../config/limits.js';
import { normaliseFeatures } from '../config/feature-flags.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { onSubscriptionWrite } from '../lib/subscription-events.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { storageTotals } from './storage-inventory.service.js';
import { windowTotals } from './usage-hourly.service.js';
import { currentUsagePeriod } from './usage-period.service.js';

const log = createLogger('entitlements');

/**
 * What a workspace may do (Phase 48.4).
 *
 * **Effective limit = staff override, else the plan's limit, plus add-ons.**
 * Resolved in one place so the meter on "My plan", the check before an action
 * and the invoice all read the same number.
 *
 * Plan limits come from `plan_limits`. A version written before 48.4, or by
 * code that still sets the old columns, has no rows; its limits are read from
 * those columns with the same translation the migration used. A workspace with
 * no live subscription gets the Free plan's limits (the published `free` plan,
 * or `FREE_FALLBACK` until there is one) — never "unlimited".
 *
 * Cached for 15 seconds per workspace and per request, and forgotten whenever a
 * subscription, limit, override or add-on is written in this process. Another
 * server sees a change within the 15 seconds.
 */

const ACTIVE = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'];
const CACHE_MS = 15_000;

/** @type {Map<string, { value: object, until: number }>} */
const cache = new Map();

onSubscriptionWrite(() => cache.clear());

/** After writing limits, overrides or add-ons. No id: every workspace. */
export function forgetEntitlements(tenantId) {
  if (tenantId) cache.delete(tenantId);
  else cache.clear();
}

/**
 * @typedef {object} EffectiveLimit
 * @property {number} value                 0 means none
 * @property {boolean} unlimited
 * @property {'HARD'|'OVERAGE'|'SOFT'} mode
 * @property {number} overageUnit
 * @property {number} overagePriceMinor
 * @property {number[]} alertPercents
 * @property {'plan'|'override'|'free'} source
 * @property {number} addOn                 how much add-ons add
 */

/**
 * @param {string} tenantId
 * @returns {Promise<{ tenantId: string, plan: object|null, subscription: object|null, fallback: string|null, features: Record<string, boolean>, limits: Record<string, EffectiveLimit> }>}
 */
export async function resolveEntitlements(tenantId) {
  const context = getContext();
  if (context?.entitlements?.has(tenantId)) return context.entitlements.get(tenantId);

  const cached = cache.get(tenantId);
  if (cached && cached.until > Date.now()) return cached.value;

  const value = await load(tenantId);
  if (cache.size > 10_000) cache.clear();
  cache.set(tenantId, { value, until: Date.now() + CACHE_MS });
  if (context) {
    context.entitlements ??= new Map();
    context.entitlements.set(tenantId, value);
  }
  return value;
}

/** One effective limit. */
export async function getLimit(tenantId, key) {
  if (!limitFor(key)) throw new Error(`Unknown limit "${key}"`);
  return (await resolveEntitlements(tenantId)).limits[key];
}

/**
 * Whether `used + more` fits. OVERAGE and SOFT always fit — going over is
 * allowed and billed or warned about; enforcement (48.5) decides what to do.
 *
 * @param {EffectiveLimit} limit
 */
export function fits(limit, used, more = 1) {
  if (limit.unlimited || limit.mode !== 'HARD') return true;
  return used + more <= limit.value;
}

async function load(tenantId) {
  const now = new Date();
  const [subscription, overrides, addOns] = await runAsSystem('resolve entitlements', () =>
    Promise.all([
      prisma.subscription.findFirst({
        where: { tenantId, status: { in: ACTIVE } },
        orderBy: { createdAt: 'desc' },
        include: { plan: true, planVersion: { include: { limits: true } } },
      }),
      prisma.tenantLimitOverride.findMany({ where: { tenantId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } }),
      prisma.tenantAddOn.findMany({
        where: { tenantId, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        include: { addOn: true },
      }),
    ]),
  );

  let base;
  let plan = null;
  let fallback = null;
  let features = {};

  if (subscription) {
    plan = planSummary(subscription.plan, subscription.planVersion);
    features = normaliseFeatures(subscription.planVersion.features);
    base = limitsOfVersion(subscription.planVersion, 'plan');
  } else {
    const free = await runAsSystem('find the free plan', () =>
      prisma.planVersion.findFirst({
        where: { isCurrent: true, plan: { key: FREE_PLAN_KEY, isActive: true, deletedAt: null } },
        include: { limits: true, plan: true },
      }),
    );
    if (free) {
      fallback = 'free-plan';
      plan = planSummary(free.plan, free);
      // A lapsed account keeps the Free plan's limits but not its features:
      // features are what a subscription pays for.
      base = limitsOfVersion(free, 'free');
    } else {
      fallback = 'free-defaults';
      base = Object.fromEntries(
        LIMITS.map((limit) => [limit.key, entry({ value: FREE_FALLBACK[limit.key] ?? 0, source: 'free' })]),
      );
    }
  }

  for (const override of overrides) {
    if (!base[override.key]) continue;
    base[override.key] = {
      ...base[override.key],
      value: Number(override.value),
      unlimited: override.unlimited,
      source: 'override',
    };
  }

  for (const owned of addOns) {
    const limit = base[owned.addOn.limitKey];
    if (!limit || !owned.addOn.isActive) continue;
    limit.addOn += Number(owned.addOn.amount) * owned.quantity;
  }
  for (const limit of Object.values(base)) if (!limit.unlimited) limit.value += limit.addOn;

  return {
    tenantId,
    plan,
    subscription: subscription
      ? {
          id: subscription.id,
          status: subscription.status,
          billingCycle: subscription.billingCycle,
          amountMinor: subscription.amountMinor,
          currency: subscription.currency,
          renewsAt: subscription.currentPeriodEnd,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
          pendingPlanId: subscription.pendingPlanId,
        }
      : null,
    fallback,
    features,
    limits: base,
  };
}

function planSummary(planRow, version) {
  return {
    id: planRow.id,
    key: planRow.key,
    name: planRow.name,
    versionId: version.id,
    version: version.version,
  };
}

function entry({ value = 0, unlimited = false, mode = 'HARD', overageUnit = 1, overagePriceMinor = 0, alertPercents = [80, 100], source }) {
  return { value, unlimited, mode, overageUnit, overagePriceMinor, alertPercents, source, addOn: 0 };
}

/** A plan version's limits: its rows, else its old columns, translated. */
export function limitsOfVersion(version, source = 'plan') {
  const rows = new Map((version.limits ?? []).map((row) => [row.key, row]));
  return Object.fromEntries(
    LIMITS.map((limit) => {
      const row = rows.get(limit.key);
      if (row) {
        return [
          limit.key,
          entry({
            value: Number(row.value),
            unlimited: row.unlimited,
            mode: row.mode,
            overageUnit: Number(row.overageUnit),
            overagePriceMinor: row.overagePriceMinor,
            alertPercents: row.alertPercents,
            source,
          }),
        ];
      }
      // Old-style fields (plan input), or for a saved version without a row,
      // what its dropped column defaulted to.
      const saved = version.id !== undefined;
      const column = limit.legacyColumn ? (version[limit.legacyColumn] ?? (saved ? LEGACY_COLUMN_DEFAULTS[limit.legacyColumn] : undefined)) : undefined;
      if (limit.legacyColumn && column !== undefined) {
        const translated = limit.fromColumn(column ?? 0);
        const overage = LEGACY_OVERAGE[limit.key];
        const price = overage ? (version[overage.priceColumn] ?? 0) : 0;
        return [
          limit.key,
          entry({
            ...translated,
            mode: price > 0 ? 'OVERAGE' : 'HARD',
            overageUnit: overage?.unit ?? 1,
            overagePriceMinor: price,
            source,
          }),
        ];
      }
      // A limit newer than this version: it did not limit anything then, so it does not now.
      return [limit.key, entry({ unlimited: true, source })];
    }),
  );
}

// =============================================================================
//  Usage against every limit — "My plan" and GET /v1/usage/entitlements
// =============================================================================

export const PERIOD_METRICS = {
  messages_per_period: 'MESSAGES',
  call_minutes_per_period: 'CALL_MINUTES',
  api_calls_per_period: 'API_CALLS',
  reports_per_period: 'REPORTS_GENERATED',
  embedding_tokens_per_period: 'EMBEDDINGS',
  pages_crawled_per_period: 'PAGES_CRAWLED',
};

/**
 * Every limit with what is used against it now.
 *
 * @param {string} tenantId
 */
export async function entitlementsWithUsage(tenantId, { now = new Date() } = {}) {
  const [entitlements, period] = await Promise.all([resolveEntitlements(tenantId), currentUsagePeriod(tenantId, now)]);
  const used = await measureUsed(tenantId, period);

  const limits = LIMITS.map((definition) => {
    const limit = entitlements.limits[definition.key];
    const value = used[definition.key] ?? null;
    return {
      key: definition.key,
      label: definition.label,
      help: definition.help,
      unit: definition.unit,
      kind: definition.kind,
      group: definition.group,
      ...limit,
      used: value,
      remaining: limit.unlimited || value === null ? null : Math.max(0, limit.value - value),
      percentUsed:
        limit.unlimited || value === null ? null : limit.value > 0 ? Math.round((value / limit.value) * 100) : value > 0 ? 100 : 0,
      over: !limit.unlimited && value !== null && value > limit.value,
    };
  });

  return {
    plan: entitlements.plan,
    subscription: entitlements.subscription,
    fallback: entitlements.fallback,
    period: { start: period.start, end: period.end },
    limits,
  };
}

async function measureUsed(tenantId, period) {
  try {
    return await runAsSystem('measure limit usage', async () => {
      const [agents, bots, callingAgents, members, sources, databases, liveApis, integrations, storage, metered] =
        await Promise.all([
          prisma.agent.count({ where: { tenantId, deletedAt: null, purpose: 'CHAT' } }),
          prisma.bot.count({ where: { tenantId, deletedAt: null } }),
          prisma.callingAgent.count({ where: { tenantId } }),
          prisma.tenantUser.count({ where: { tenantId, deletedAt: null } }),
          prisma.dataSource.count({ where: { tenantId, deletedAt: null, type: { notIn: ['RECORD', 'DATABASE_TABLE'] } } }),
          prisma.knowledgeDatabase.count({ where: { tenantId, deletedAt: null } }),
          prisma.liveApi.count({ where: { tenantId, deletedAt: null } }),
          prisma.integration.count({ where: { tenantId, deletedAt: null } }),
          storageTotals(tenantId),
          windowTotals(tenantId, Object.values(PERIOD_METRICS), period.start, period.end),
        ]);
      const byMetric = metered;
      return {
        ai_agents: agents,
        bots,
        calling_agents: callingAgents,
        team_members: members,
        data_sources: sources,
        knowledge_databases: databases,
        live_apis: liveApis,
        integrations,
        storage_bytes: storage.totalBytes,
        ...Object.fromEntries(Object.entries(PERIOD_METRICS).map(([key, metric]) => [key, byMetric[metric] ?? 0])),
      };
    });
  } catch (error) {
    log.error({ err: error, tenantId }, 'Could not measure usage against limits');
    return {};
  }
}

/** The limit an old quota name (`maxAgents`, `storageMbQuota`, …) now is. */
export function limitKeyForQuota(quotaKey) {
  return LEGACY_QUOTA_KEYS[quotaKey] ?? null;
}
