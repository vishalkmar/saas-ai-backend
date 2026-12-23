import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { getLiveSubscription } from './subscription.service.js';
import { calculateOverage } from './overage.service.js';
import { resolvePlanForTenant } from './plan.service.js';

const log = createLogger('tenant-overview');

/**
 * The customer's own dashboard (modules 12.02, 12.08).
 *
 * ## What this screen is for
 *
 * A customer opens it to answer three questions, in this order: *is my agent
 * working*, *how much of my plan have I used*, and *what needs my attention*.
 * Everything below serves one of those; anything that served none of them would
 * be decoration on the screen people see most.
 *
 * ## Real data, and honest about the parts that are not there yet
 *
 * Agents, data sources and team members are countable today. Conversations and
 * messages exist as tables and have no writer until Phases 20 and 29, so those
 * figures are genuinely zero rather than absent — and `dataAvailableFrom` says
 * which phase fills each one in, so a zero on the screen can be read correctly
 * instead of looking like a bug.
 */

/**
 * @param {string} tenantId
 * @param {object} [options]
 * @param {number} [options.days]  window for the activity figures
 * @param {Date} [options.now]
 */
export async function getTenantOverview(tenantId, { days = 30, now = new Date() } = {}) {
  const since = new Date(now.getTime() - days * 86_400_000);

  const [plan, subscription, agents, sources, team, conversations, messages, setupSignals, calling] =
    await Promise.all([
      resolvePlanForTenant(tenantId),
      getLiveSubscription(tenantId, { required: false }),
      runAsSystem('load agents for the overview', () =>
        prisma.agent.findMany({
          where: { tenantId, deletedAt: null, purpose: 'CHAT' },
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            isDefault: true,
            lastTrainedAt: true,
          },
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
        }),
      ),
      runAsSystem('count data sources by status', () =>
        prisma.dataSource.groupBy({
          by: ['status'],
          where: { tenantId, deletedAt: null, type: { notIn: ['RECORD', 'DATABASE_TABLE'] } },
          _count: { _all: true },
        }),
      ),
      runAsSystem('count the team', () => prisma.tenantUser.count({ where: { tenantId, deletedAt: null } })),
      runAsSystem('count conversations', () =>
        prisma.conversation.groupBy({
          by: ['channel'],
          where: { tenantId, startedAt: { gte: since } },
          _count: { _all: true },
        }),
      ),
      runAsSystem('count messages in the window', () =>
        prisma.message.count({ where: { tenantId, createdAt: { gte: since } } }),
      ),
      loadSetupSignals(tenantId, now),
      // 2026-12-21: the calling agent's knowledge, for the Training Studio only.
      runAsSystem('find the calling agent’s knowledge', () =>
        prisma.agent.findFirst({
          where: { tenantId, deletedAt: null, purpose: 'CALLING' },
          select: { id: true, name: true, status: true },
        }),
      ),
    ]);

  const sourceCounts = Object.fromEntries(sources.map((r) => [r.status, r._count._all]));
  const totalSources = Object.values(sourceCounts).reduce((sum, n) => sum + n, 0);

  /*
   * "Failed" is surfaced on its own rather than folded into a total, because it
   * is the only source status a customer can act on. A dashboard that says
   * "24 sources" when three of them never indexed is one that hides the
   * problem it exists to reveal.
   */
  const failedSources = sourceCounts.FAILED ?? 0;
  const indexedSources = sourceCounts.INDEXED ?? 0;

  const usage = {
    maxAgents: agents.length,
    maxDataSources: totalSources,
    maxTeamMembers: team,
    monthlyMessageQuota: messages,
  };

  const overage =
    subscription && plan
      ? await calculateOverage({
          tenantId,
          planVersion: quotaShape(plan),
          periodStart: subscription.currentPeriodStart,
          periodEnd: subscription.currentPeriodEnd,
        }).catch((error) => {
          // Advisory on this screen. A failure to price overage must not stop
          // the customer seeing how their agents are doing.
          log.warn({ err: error, tenantId }, 'Overage calculation failed on the overview');
          return null;
        })
      : null;

  return {
    generatedAt: now,
    windowDays: days,
    plan: plan
      ? {
          key: plan.planKey,
          name: plan.planName,
          status: plan.status,
          features: plan.features,
          quotas: plan.quotas,
        }
      : null,
    subscription: subscription
      ? {
          status: subscription.status,
          currentPeriodEnd: subscription.currentPeriodEnd,
          trialEndsAt: subscription.trialEndsAt,
          cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        }
      : null,
    usage,
    quotaUsage: buildQuotaUsage(plan?.quotas, usage),
    agents: {
      total: agents.length,
      live: agents.filter((a) => a.status === 'LIVE').length,
      training: agents.filter((a) => a.status === 'TRAINING').length,
      draft: agents.filter((a) => a.status === 'DRAFT').length,
      list: agents.slice(0, 5),
      calling,
    },
    dataSources: {
      total: totalSources,
      indexed: indexedSources,
      failed: failedSources,
      processing: totalSources - indexedSources - failedSources,
      byStatus: sourceCounts,
    },
    setup: buildSetup({
      indexedSources,
      processingSources: totalSources - indexedSources - failedSources,
      team,
      ...setupSignals,
    }),
    conversations: {
      total: conversations.reduce((sum, r) => sum + r._count._all, 0),
      byChannel: Object.fromEntries(conversations.map((r) => [r.channel, r._count._all])),
    },
    messages,
    currentOverage: overage ? { totalMinor: overage.totalMinor, lines: overage.lines } : null,
    /*
     * Which phase makes each figure real. Without this a customer — or a
     * developer three months from now — reads a zero as a broken query rather
     * than as a feature that has not shipped.
     */
    dataAvailableFrom: {
      agents: 'now',
      dataSources: 'now',
      conversations: 'Phase 20',
      messages: 'Phase 20',
      usageCost: 'Phase 29',
    },
  };
}

/** `calculateOverage` reads a plan version: its limit rows, or the old fields translated. */
function quotaShape(plan) {
  return {
    monthlyMessageQuota: plan.quotas?.monthlyMessageQuota ?? 0,
    monthlyCallMinutes: plan.quotas?.monthlyCallMinutes ?? 0,
    overagePer1kMessagesMinor: plan.pricing?.overagePer1kMessagesMinor ?? 0,
    overagePerCallMinuteMinor: plan.pricing?.overagePerCallMinuteMinor ?? 0,
    // Phase 48.18: the real rows, so every billed limit is priced, not just two.
    ...(plan.versionLimits?.length ? { limits: plan.versionLimits } : {}),
  };
}

/**
 * Quota bars, with the percentage computed once here.
 *
 * The alternative is every screen dividing used by limit itself, and one of
 * them dividing by zero on an unlimited plan. A limit of `0` means unlimited in
 * this schema, which is exactly the value that breaks a naive percentage.
 */
function buildQuotaUsage(quotas, usage) {
  if (!quotas) return [];

  return Object.entries(quotas)
    .filter(([key]) => usage[key] !== undefined)
    .map(([key, limit]) => {
      const used = usage[key] ?? 0;
      const unlimited = !limit || limit <= 0;

      return {
        key,
        used,
        limit: unlimited ? null : limit,
        unlimited,
        percentUsed: unlimited ? null : Math.min(100, Math.round((used / limit) * 100)),
        // Warn before it bites. 80% is early enough to upgrade without a
        // scramble and late enough not to nag.
        warning: !unlimited && used / limit >= 0.8,
        exceeded: !unlimited && used > limit,
      };
    });
}

// =============================================================================
//  Global search (module 12.08)
// =============================================================================

/**
 * Search across everything the customer owns.
 *
 * ## Scoped by the isolation layer, and by an explicit `tenantId` as well
 *
 * These queries run inside the tenant scope, so the Prisma extension adds the
 * filter. The explicit `tenantId` in each `where` is belt and braces on the one
 * endpoint whose entire job is to return arbitrary rows matching arbitrary
 * text — the place where a scoping mistake would be most valuable to an
 * attacker and least visible to us.
 *
 * ## `contains`, not full-text
 *
 * Postgres full-text would rank better and needs an index, a tsvector column
 * and a migration per searchable table. At the volume one workspace has, an
 * indexed prefix match is instant and understandable. This is worth revisiting
 * when a customer has enough conversations for ranking to matter — which is
 * also when Phase 20 has actually produced some.
 *
 * @param {string} tenantId
 * @param {string} query
 * @param {number} [limit]  per category
 */
/**
 * Neutralise LIKE metacharacters in a search term.
 *
 * Prisma's `contains` is parameterised — there is no injection here — but it
 * builds an `ILIKE '%' || $1 || '%'` and does **not** escape the pattern
 * characters inside `$1`. So a search for `%` matches every row in the
 * workspace, and a search for `a_c` matches "abc". Both are wrong in the same
 * quiet way: the results do not correspond to what the customer typed.
 *
 * Postgres' default LIKE escape character is the backslash, so a backslash in
 * the term has to be doubled before the others are prefixed with it.
 */
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Channels a customer's customers reach the agent through (not a knowledge source). */
const CHANNEL_INTEGRATIONS = ['WEBSITE_WIDGET', 'WHATSAPP', 'EMAIL', 'VOICE', 'SLACK', 'CUSTOM_WEBHOOK'];

/**
 * What the setup checklist needs to know, counted rather than fetched
 * (Phase 35, module 35.01). Not limited to the overview's window: having
 * tested the agent once, ever, is what the step means.
 */
async function loadSetupSignals(tenantId, now) {
  const [publishedPersonas, playgroundConversations, connectedChannels, liveKeys] = await runAsSystem(
    'load setup checklist signals',
    () =>
      Promise.all([
        prisma.systemPromptConfig.count({ where: { tenantId, isPublished: true } }),
        prisma.conversation.count({ where: { tenantId, channel: 'PLAYGROUND' } }),
        prisma.integration.count({
          where: { tenantId, deletedAt: null, status: 'CONNECTED', type: { in: CHANNEL_INTEGRATIONS } },
        }),
        // A live or widget key that still works counts as connected: the API
        // and the widget are channels too, configured on the keys page.
        prisma.apiKey.count({
          where: {
            tenantId,
            revokedAt: null,
            type: { in: ['LIVE', 'PUBLIC_WIDGET'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        }),
      ]),
  );
  return { publishedPersonas, playgroundConversations, connectedChannels: connectedChannels + liveKeys };
}

/**
 * The checklist a new workspace follows to go live (Phase 35, module 35.01).
 *
 * Decided here rather than on the screen, so "is this workspace set up?" has
 * one answer wherever it is asked. The wording and links belong to the
 * frontend; this says only which steps are done. `team` is optional — a
 * workspace of one is a real workspace — so it never holds back `complete`.
 */
export function buildSetup({
  indexedSources,
  processingSources = 0,
  publishedPersonas,
  playgroundConversations,
  connectedChannels,
  team,
}) {
  const steps = [
    { key: 'train', done: indexedSources > 0, inProgress: indexedSources === 0 && processingSources > 0 },
    { key: 'persona', done: publishedPersonas > 0 },
    { key: 'test', done: playgroundConversations > 0 },
    { key: 'connect', done: connectedChannels > 0 },
    { key: 'team', done: team > 1, optional: true },
  ].map((step) => ({ inProgress: false, optional: false, ...step }));

  const required = steps.filter((step) => !step.optional);
  return {
    steps,
    completed: required.filter((step) => step.done).length,
    total: required.length,
    complete: required.every((step) => step.done),
  };
}

export async function searchWorkspace(tenantId, query, { limit = 5 } = {}) {
  const q = String(query ?? '').trim();

  // Two characters matches almost everything and scans the table to prove it.
  if (q.length < 2) {
    return { query: q, results: [], tooShort: true };
  }

  const like = { contains: escapeLike(q), mode: 'insensitive' };

  const [agents, sources, conversations] = await runAsSystem('search a workspace', () =>
    Promise.all([
      prisma.agent.findMany({
        where: { tenantId, deletedAt: null, purpose: 'CHAT', OR: [{ name: like }, { description: like }] },
        select: { id: true, name: true, slug: true, status: true },
        take: limit,
      }),
      prisma.dataSource.findMany({
        where: {
          tenantId,
          deletedAt: null,
          OR: [{ name: like }, { originalFilename: like }],
        },
        select: { id: true, name: true, type: true, status: true, agentId: true },
        take: limit,
      }),
      prisma.conversation.findMany({
        where: {
          tenantId,
          OR: [{ endUserName: like }, { endUserIdentifier: like }, { externalId: like }],
        },
        select: {
          id: true,
          channel: true,
          status: true,
          endUserName: true,
          endUserIdentifier: true,
          startedAt: true,
        },
        orderBy: { startedAt: 'desc' },
        take: limit,
      }),
    ]),
  );

  /*
   * One flat list, each row carrying its own type and destination.
   *
   * Grouped-by-category is the obvious shape and the wrong one for a command
   * palette: somebody typing a filename wants the top hit under the cursor, not
   * to pick a section first.
   */
  const results = [
    ...agents.map((a) => ({
      type: 'agent',
      id: a.id,
      title: a.name,
      subtitle: `Agent · ${titleCase(a.status)}`,
      link: '/app/training',
    })),
    ...sources.map((s) => ({
      type: 'source',
      id: s.id,
      title: s.name,
      subtitle: `${titleCase(s.type)} · ${titleCase(s.status)}`,
      link: '/app/knowledge',
    })),
    ...conversations.map((c) => ({
      type: 'conversation',
      id: c.id,
      title: c.endUserName ?? c.endUserIdentifier ?? 'Conversation',
      subtitle: `${titleCase(c.channel)} · ${titleCase(c.status)}`,
      link: `/app/playground?conversation=${c.id}`,
    })),
  ];

  return {
    query: q,
    results,
    counts: { agents: agents.length, sources: sources.length, conversations: conversations.length },
  };
}

function titleCase(value) {
  return String(value ?? '')
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
