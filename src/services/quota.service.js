import { limitFor } from '../config/limits.js';
import { QuotaExceededError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { getLimit } from './entitlement.service.js';
import { storageTotals } from './storage-inventory.service.js';
import { windowTotals } from './usage-hourly.service.js';
import { currentUsagePeriod } from './usage-period.service.js';

const log = createLogger('quota');

/**
 * Putting limits into force (Phase 48.5).
 *
 * Two kinds of check:
 *
 * - **Things that exist** (agents, bots, members, sources, databases, storage):
 *   the live count is the truth, and a short-lived *hold* in `usage_counters`
 *   covers the moment between checking and creating. Two requests at once each
 *   take a hold in one conditional UPDATE; the second sees the first's hold
 *   and is refused if both would not fit. The hold is let go as soon as the
 *   thing is created (or fails), and ignored after a few minutes so a crashed
 *   request cannot keep room forever.
 * - **Monthly allowances** (messages, minutes, reports): counted from the usage
 *   ledger, as before, in their own services.
 *
 * Only HARD limits stop anything. OVERAGE is allowed and billed, SOFT allowed
 * and warned about (the alert job, below).
 */

/** A hold nobody let go of stops counting after this. */
const HOLD_MS = 5 * 60_000;
const MB = 1_048_576;

/** The live count behind each "how many may exist" limit. */
const LIVE_COUNTS = {
  ai_agents: (tenantId) => prisma.agent.count({ where: { tenantId, deletedAt: null, purpose: 'CHAT' } }),
  bots: (tenantId) => prisma.bot.count({ where: { tenantId, deletedAt: null } }),
  calling_agents: (tenantId) => prisma.callingAgent.count({ where: { tenantId } }),
  team_members: (tenantId) => prisma.tenantUser.count({ where: { tenantId, deletedAt: null } }),
  data_sources: (tenantId) =>
    prisma.dataSource.count({ where: { tenantId, deletedAt: null, type: { notIn: ['RECORD', 'DATABASE_TABLE'] } } }),
  knowledge_databases: (tenantId) => prisma.knowledgeDatabase.count({ where: { tenantId, deletedAt: null } }),
  live_apis: (tenantId) => prisma.liveApi.count({ where: { tenantId, deletedAt: null } }),
  integrations: (tenantId) => prisma.integration.count({ where: { tenantId, deletedAt: null } }),
  storage_bytes: async (tenantId) => (await storageTotals(tenantId)).totalBytes,
};

/**
 * Run `create` only if one more (or `adding` more) fits under a HARD limit.
 *
 * @template T
 * @param {string} tenantId
 * @param {keyof typeof LIVE_COUNTS} key
 * @param {() => Promise<T>} create
 * @param {{ adding?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withLimitSlot(tenantId, key, create, { adding = 1 } = {}) {
  const release = await holdRoom(tenantId, key, adding);
  try {
    return await create();
  } finally {
    await release();
  }
}

/**
 * Hold room for `adding` more under a HARD limit, or throw the limit error.
 * Returns the function that lets the hold go — call it once the thing exists
 * (or failed). Unlimited, OVERAGE and SOFT limits hold nothing.
 *
 * @param {string} tenantId
 * @param {keyof typeof LIVE_COUNTS} key
 * @param {number} [adding]
 * @returns {Promise<() => Promise<void>>}
 */
export async function holdRoom(tenantId, key, adding = 1) {
  const limit = await getLimit(tenantId, key);
  if (limit.unlimited || limit.mode !== 'HARD') return async () => {};

  const count = () => runAsSystem(`count ${key}`, () => LIVE_COUNTS[key](tenantId));
  const live = await count();
  if (live + adding > limit.value) throw limitReached(key, limit, live, adding);

  const held = await hold(tenantId, key, adding, live, limit.value);
  // Refused because others are being created right now: as far as anyone can
  // tell, the limit is reached.
  if (held === null) throw limitReached(key, limit, Math.max(live, limit.value), adding);

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await letGo(tenantId, key, adding);
  };

  // Something may have been created between the count and the hold: count
  // again, with every hold. This can refuse a request that would just have
  // fitted, at the exact moment another finishes — never let one through
  // that does not.
  const again = await count();
  if (again + held > limit.value) {
    await release();
    throw limitReached(key, limit, Math.max(again, limit.value), adding);
  }
  return release;
}

/** Refuse now if one more would not fit; for paths that create in several steps. */
export async function assertRoom(tenantId, key, adding = 1) {
  const limit = await getLimit(tenantId, key);
  if (limit.unlimited || limit.mode !== 'HARD') return;
  const live = await runAsSystem(`count ${key}`, () => LIVE_COUNTS[key](tenantId));
  if (live + adding > limit.value) throw limitReached(key, limit, live, adding);
}

/** Take a hold if `live + holds + adding` fits; returns the holds after, or null. */
async function hold(tenantId, key, adding, live, limitValue) {
  return runAsSystem('hold room under a limit', async () => {
    await prisma.$executeRaw`
      INSERT INTO usage_counters (tenant_id, key, period_start, reserved, updated_at)
      VALUES (${tenantId}::uuid, ${key}, '1970-01-01 00:00:00'::timestamp, 0, now())
      ON CONFLICT DO NOTHING`;
    const rows = await prisma.$queryRaw`
      UPDATE usage_counters
         SET reserved = (CASE WHEN updated_at < now() - ${`${HOLD_MS} milliseconds`}::interval THEN 0 ELSE reserved END) + ${adding},
             updated_at = now()
       WHERE tenant_id = ${tenantId}::uuid AND key = ${key} AND period_start = '1970-01-01 00:00:00'::timestamp
         AND ${live}::bigint + (CASE WHEN updated_at < now() - ${`${HOLD_MS} milliseconds`}::interval THEN 0 ELSE reserved END)
             + ${adding} <= ${limitValue}::bigint
      RETURNING reserved`;
    return rows.length ? Number(rows[0].reserved) : null;
  });
}

async function letGo(tenantId, key, adding) {
  try {
    await runAsSystem('let go of a hold', () =>
      prisma.$executeRaw`
        UPDATE usage_counters SET reserved = GREATEST(reserved - ${adding}, 0)
         WHERE tenant_id = ${tenantId}::uuid AND key = ${key} AND period_start = '1970-01-01 00:00:00'::timestamp`,
    );
  } catch (error) {
    log.warn({ err: error, tenantId, key }, 'Could not let go of a hold; it lapses on its own');
  }
}

// =============================================================================
//  Monthly allowances
// =============================================================================

const PERIOD_METRICS = {
  messages_per_period: 'MESSAGES',
  call_minutes_per_period: 'CALL_MINUTES',
  api_calls_per_period: 'API_CALLS',
  reports_per_period: 'REPORTS_GENERATED',
  embedding_tokens_per_period: 'EMBEDDINGS',
  pages_crawled_per_period: 'PAGES_CRAWLED',
};

/**
 * What is left of a monthly allowance in the current usage month. `remaining`
 * is Infinity when nothing stops at the limit (unlimited, OVERAGE, SOFT).
 *
 * @param {string} tenantId
 * @param {keyof typeof PERIOD_METRICS} key
 */
export async function monthlyRoom(tenantId, key) {
  const [limit, period] = await Promise.all([getLimit(tenantId, key), currentUsagePeriod(tenantId)]);
  const used = await runAsSystem(`count ${key}`, async () => {
    const totals = await windowTotals(tenantId, [PERIOD_METRICS[key]], period.start, period.end);
    return totals[PERIOD_METRICS[key]];
  });
  const stops = !limit.unlimited && limit.mode === 'HARD';
  return { limit, used, period, remaining: stops ? Math.max(0, limit.value - used) : Infinity };
}

/**
 * Stop a background job for a used-up allowance: permanent (another attempt
 * this month would fail the same way) and shown to the customer.
 */
export function monthlyLimitReached(key, room) {
  const label = limitFor(key)?.label ?? key;
  const resets = room.period.end.toISOString().slice(0, 10);
  const error = new QuotaExceededError(key, room.limit.value, room.used, {
    message: `This month's ${label.toLowerCase()} allowance (${room.limit.value.toLocaleString('en-IN')}) is used up. It resets on ${resets}; upgrade your plan or ask for more on Usage & Billing to continue now.`,
    details: { key, resetsAt: room.period.end, upgradeUrl: '/app/usage', requestUrl: '/app/usage' },
  });
  error.permanent = true;
  error.expose = true;
  return error;
}

// =============================================================================
//  Storage
// =============================================================================

/**
 * Learning a source keeps its passages and their search index. Refuse before
 * any of it is written when the workspace's storage cannot take it, instead of
 * finding out after paying for the embeddings.
 *
 * @param {{ id: string, tenantId: string }} dataSource
 * @param {Array<{ content: string }>} chunks
 */
export async function assertLearningFits(dataSource, chunks, { vectorBytes = 2048 * 4 + 8 } = {}) {
  const limit = await getLimit(dataSource.tenantId, 'storage_bytes');
  if (limit.unlimited || limit.mode !== 'HARD') return;

  const text = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.content ?? '', 'utf8'), 0);
  const needed = text + chunks.length * vectorBytes;

  const [totals, previous] = await Promise.all([
    storageTotals(dataSource.tenantId),
    runAsSystem('learned so far', () =>
      prisma.storageObject.aggregate({
        where: { ownerType: 'data_source', ownerId: dataSource.id, category: { in: ['LEARNED_TEXT', 'VECTORS'] }, deletedAt: null },
        _sum: { bytes: true },
      }),
    ),
  ]);
  // Learning again replaces what was learned before.
  const after = totals.totalBytes - Number(previous._sum.bytes ?? 0n) + needed;
  if (after <= limit.value) return;

  const error = limitReached('storage_bytes', limit, totals.totalBytes, needed);
  error.permanent = true; // trying again tomorrow needs more room, not another attempt
  error.expose = true;
  throw error;
}

// =============================================================================
//  The error a customer sees
// =============================================================================

/**
 * @param {string} key
 * @param {import('./entitlement.service.js').EffectiveLimit} limit
 * @param {number} used
 * @param {number} adding
 */
export function limitReached(key, limit, used, adding = 1) {
  const definition = limitFor(key);
  const label = definition?.label ?? key;
  let message;
  if (key === 'storage_bytes') {
    const free = Math.max(0, limit.value - used);
    message =
      `This needs ${formatBytes(adding)}, and ${formatBytes(free)} of your ${formatBytes(limit.value)} storage is free. ` +
      'Delete files you no longer need, or upgrade your plan or ask for more storage on Usage & Billing.';
  } else if (limit.value === 0) {
    message = `${label} are not included in your plan. Upgrade your plan on Usage & Billing to use them.`;
  } else {
    message =
      `Your plan allows ${limit.value.toLocaleString('en-IN')} ${label.toLowerCase()}, and you have ${used.toLocaleString('en-IN')}. ` +
      'Remove one, or upgrade your plan or ask for more on Usage & Billing.';
  }
  return new QuotaExceededError(key, limit.value, used, {
    message,
    details: { key, unit: definition?.unit ?? null, adding, upgradeUrl: '/app/usage', requestUrl: '/app/usage' },
  });
}

function formatBytes(bytes) {
  if (bytes >= 1024 * MB) return `${(bytes / (1024 * MB)).toFixed(bytes >= 10 * 1024 * MB ? 0 : 1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 10 * MB ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}
