import { AppError, NotFoundError, ValidationError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { recordAudit } from './audit.service.js';
import { API_SCOPES, issueApiKey } from './api-key.service.js';
import { getLimit } from './entitlement.service.js';
import { withLimitSlot } from './quota.service.js';

/**
 * A workspace's AI agents (2026-12-07, at the owner's request).
 *
 * One workspace can run several agents — one for support, one for sales, one
 * per brand — and each is trained on its own data. An agent is the unit a
 * customer integrates: it has a name, an id and keys of its own, and a key
 * issued for one agent can never be answered by another (`resolveAgent` in
 * the public API refuses it). That is what keeps two websites from crossing
 * wires when both use the same account.
 */

/** No workspace runs more than this, whatever its plan says. */
export const MAX_AGENTS = 5;

export class AgentLimitError extends AppError {
  constructor(limit) {
    super({
      code: 'AGENT_LIMIT_REACHED',
      message:
        limit >= MAX_AGENTS
          ? `You already have ${limit} AI agents, the most a workspace can have. Delete one to create another.`
          : `Your plan allows ${limit} AI agent${limit === 1 ? '' : 's'}. Upgrade to create more (up to ${MAX_AGENTS}).`,
      status: 409,
      details: { limit },
    });
  }
}

/** How many agents this workspace may have: its plan's number, capped at five. */
export async function agentLimit(tenantId) {
  const limit = await getLimit(tenantId, 'ai_agents');
  return limit.unlimited ? MAX_AGENTS : Math.min(limit.value, MAX_AGENTS);
}

// The agent's own chat keys. Its sync key (scope `train`, 2026-12-11) is listed
// on the Data Sync tab instead, and never replaced by a chat-key rotation.
const NOT_SYNC_KEY = { NOT: { scopes: { has: API_SCOPES.TRAIN } } };
const activeKeys = { where: { revokedAt: null, ...NOT_SYNC_KEY }, orderBy: { createdAt: 'asc' } };

function present(agent) {
  return {
    id: agent.id,
    name: agent.name,
    slug: agent.slug,
    description: agent.description,
    status: agent.status,
    isDefault: agent.isDefault,
    lastTrainedAt: agent.lastTrainedAt,
    createdAt: agent.createdAt,
    counts: {
      documents: agent._count?.dataSources ?? 0,
      answers: agent._count?.trainedAnswers ?? 0,
      liveApis: agent._count?.liveApis ?? 0,
      conversations: agent._count?.conversations ?? 0,
    },
    // One test key and one live key per agent (owner request, 2026-12-10):
    // the newest of each. Prefixes only — a secret is shown once, never again.
    keys: latestPerType(agent.apiKeys ?? []).map(presentKey),
    testKey: presentKey(latestPerType(agent.apiKeys ?? []).find((key) => key.type === 'TEST')),
    liveKey: presentKey(latestPerType(agent.apiKeys ?? []).find((key) => key.type === 'LIVE')),
  };
}

function presentKey(key) {
  if (!key) return null;
  return {
    id: key.id,
    name: key.name,
    type: key.type,
    keyPrefix: key.keyPrefix,
    lastUsedAt: key.lastUsedAt,
    createdAt: key.createdAt,
  };
}

/** The newest active key of each type, test first. */
function latestPerType(keys) {
  const newest = new Map();
  for (const key of keys) {
    const held = newest.get(key.type);
    if (!held || key.createdAt > held.createdAt) newest.set(key.type, key);
  }
  return ['TEST', 'LIVE', 'PUBLIC_WIDGET'].map((type) => newest.get(type)).filter(Boolean);
}

const withDetail = {
  apiKeys: activeKeys,
  _count: {
    select: {
      dataSources: { where: { deletedAt: null, type: { notIn: ['RECORD', 'DATABASE_TABLE'] } } },
      trainedAnswers: true,
      liveApis: { where: { deletedAt: null } },
      conversations: true,
    },
  },
};

export async function listAgents(tenantId) {
  const [agents, limit] = await Promise.all([
    prisma.agent.findMany({
      // Never the calling agent's knowledge (2026-12-21): it has its own console.
      where: { tenantId, deletedAt: null, purpose: 'CHAT' },
      include: withDetail,
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    }),
    agentLimit(tenantId),
  ]);
  return { agents: agents.map(present), limit, max: MAX_AGENTS };
}

async function findOwn(tenantId, id) {
  const agent = await prisma.agent.findFirst({ where: { id, tenantId, deletedAt: null, purpose: 'CHAT' } });
  if (!agent) throw new NotFoundError('Agent');
  return agent;
}

async function assertNameFree(tenantId, name, exceptId) {
  const clash = await prisma.agent.findFirst({
    where: {
      tenantId,
      deletedAt: null,
      name: { equals: name, mode: 'insensitive' },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true },
  });
  if (clash) {
    throw new ValidationError([{ path: 'name', message: 'You already have an AI agent with this name.' }]);
  }
}

/** A slug unique in the workspace — deleted agents keep theirs, so they count too. */
async function freeSlug(tenantId, name) {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'agent';
  const taken = new Set(
    (
      await prisma.agent.findMany({
        where: { tenantId, slug: { startsWith: base } },
        select: { slug: true },
      })
    ).map((row) => row.slug),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
}

/**
 * Create an agent and its first two keys.
 *
 * Both keys are tied to the new agent. The test key answers "I am working" so a
 * developer can wire it in without spending anything; the live key answers from
 * this agent's training. Their secrets are in the response and nowhere else.
 */
export async function createAgent({ tenantId, userId, name, description }) {
  const limit = await agentLimit(tenantId);
  const count = await prisma.agent.count({ where: { tenantId, deletedAt: null, purpose: 'CHAT' } });
  if (count >= limit) throw new AgentLimitError(limit);

  await assertNameFree(tenantId, name);

  // Phase 48.5: the plan's limit, held atomically while the agent is created.
  const agent = await withLimitSlot(tenantId, 'ai_agents', async () => prisma.agent.create({
    data: {
      tenantId,
      name,
      slug: await freeSlug(tenantId, name),
      description: description || null,
      status: 'DRAFT',
      // The first agent becomes the default — the one a key with no agent answers as.
      isDefault: count === 0,
    },
  }));

  const issued = [];
  for (const type of ['TEST', 'LIVE']) {
    issued.push(
      await issueApiKey({
        tenantId,
        agentId: agent.id,
        name: `${name} — ${type === 'LIVE' ? 'live' : 'test'}`,
        type,
        scopes: [API_SCOPES.CHAT, API_SCOPES.READ],
        createdById: userId,
      }),
    );
  }

  await recordAudit({
    action: 'agent.created',
    entityType: 'Agent',
    entityId: agent.id,
    tenantId,
    after: { name },
  });

  const fresh = await prisma.agent.findFirst({ where: { id: agent.id }, include: withDetail });
  return {
    agent: present(fresh),
    // Shown once. Losing them means issuing new ones, not recovering these.
    secrets: issued.map((key) => ({ id: key.id, type: key.type, key: key.key })),
  };
}

export async function updateAgent(tenantId, id, { name, description }) {
  await findOwn(tenantId, id);
  if (name !== undefined) await assertNameFree(tenantId, name, id);

  await prisma.agent.update({
    where: { id },
    data: {
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description: description || null } : {}),
    },
  });
  const fresh = await prisma.agent.findFirst({ where: { id }, include: withDetail });
  return present(fresh);
}

/**
 * Delete an agent: its keys stop working at once, its training stops being
 * answered from. Soft — the row and its conversations stay for the records.
 *
 * The last agent cannot go: a workspace with none has nothing to answer with,
 * and every key without an agent would start failing.
 */
export async function deleteAgent(tenantId, id) {
  const agent = await findOwn(tenantId, id);
  const others = await prisma.agent.findMany({
    where: { tenantId, deletedAt: null, purpose: 'CHAT', id: { not: id } },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (others.length === 0) {
    throw new ValidationError(
      [{ path: 'id', message: 'This is your only AI agent. Create another before deleting it.' }],
      'Your only AI agent cannot be deleted.',
    );
  }

  const now = new Date();
  await prisma.$transaction([
    prisma.apiKey.updateMany({ where: { tenantId, agentId: id, revokedAt: null }, data: { revokedAt: now } }),
    prisma.agent.update({ where: { id }, data: { deletedAt: now, isDefault: false } }),
    ...(agent.isDefault
      ? [prisma.agent.update({ where: { id: others[0].id }, data: { isDefault: true } })]
      : []),
  ]);

  await recordAudit({
    action: 'agent.deleted',
    entityType: 'Agent',
    entityId: id,
    tenantId,
    before: { name: agent.name },
  });

  return { id, deleted: true };
}

/**
 * A fresh key for one agent, **replacing** the one it had of that type
 * (owner request, 2026-12-10): every agent has exactly one test key and one
 * live key, like most API dashboards. The old key stops working the moment the
 * new one exists — that is what makes this a rotation, and why the UI warns.
 */
export async function issueAgentKey({ tenantId, userId, agentId, type }) {
  const agent = await findOwn(tenantId, agentId);
  const key = await issueApiKey({
    tenantId,
    agentId,
    name: `${agent.name} — ${type === 'LIVE' ? 'live' : 'test'}`,
    type,
    scopes: [API_SCOPES.CHAT, API_SCOPES.READ],
    createdById: userId,
  });
  const replaced = await prisma.apiKey.updateMany({
    where: { tenantId, agentId, type, revokedAt: null, id: { not: key.id }, ...NOT_SYNC_KEY },
    data: { revokedAt: new Date() },
  });
  if (replaced.count > 0) {
    await recordAudit({
      action: 'apikey.rotated',
      entityType: 'ApiKey',
      entityId: key.id,
      tenantId,
      after: { agentId, type, revokedOlder: replaced.count },
    });
  }
  return { id: key.id, type: key.type, keyPrefix: key.keyPrefix, key: key.key, replaced: replaced.count };
}

/**
 * One-off tidy-up for agents made before rotation existed: keep the newest key
 * of each type per agent, revoke the rest. Idempotent.
 */
export async function revokeSupersededAgentKeys(tenantId) {
  const keys = await prisma.apiKey.findMany({
    where: { ...(tenantId ? { tenantId } : {}), agentId: { not: null }, revokedAt: null, ...NOT_SYNC_KEY },
    select: { id: true, agentId: true, type: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
  const kept = new Set();
  const stale = [];
  for (const key of keys) {
    const slot = `${key.agentId}:${key.type}`;
    if (kept.has(slot)) stale.push(key.id);
    else kept.add(slot);
  }
  if (stale.length > 0) {
    await prisma.apiKey.updateMany({ where: { id: { in: stale } }, data: { revokedAt: new Date() } });
  }
  return stale.length;
}

/**
 * The agent's sync key (2026-12-11): what the customer's server uses to push
 * records to this agent. Scope `train` only — it cannot chat, read
 * conversations or see reports — and bound to this one agent. A new one
 * replaces the old one at once.
 */
export async function issueSyncKey({ tenantId, userId, agentId }) {
  const agent = await findOwn(tenantId, agentId);
  const key = await issueApiKey({
    tenantId,
    agentId,
    name: `${agent.name} — sync`,
    type: 'LIVE',
    scopes: [API_SCOPES.TRAIN],
    createdById: userId,
  });
  await prisma.apiKey.updateMany({
    where: { tenantId, agentId, revokedAt: null, id: { not: key.id }, scopes: { has: API_SCOPES.TRAIN } },
    data: { revokedAt: new Date() },
  });
  return { id: key.id, keyPrefix: key.keyPrefix, key: key.key };
}

/** The sync key in force, prefix only. */
export async function currentSyncKey(tenantId, agentId) {
  const key = await prisma.apiKey.findFirst({
    where: { tenantId, agentId, revokedAt: null, scopes: { has: API_SCOPES.TRAIN } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, keyPrefix: true, createdAt: true, lastUsedAt: true },
  });
  return key;
}
