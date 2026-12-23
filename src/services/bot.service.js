import { checkPublishable, checkStructure, emptyFlow, norm } from '../lib/bot-flow.js';
import { ownedMediaKey, MEDIA_TYPES } from './bot-assets.service.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { releaseOwner, trackObject } from './storage-inventory.service.js';
import { withLimitSlot } from './quota.service.js';

const log = createLogger('bots');

/**
 * Bots: building and publishing them (Phase 38). Running them is
 * `bot-runtime.service.js`.
 *
 * ## Draft and published are two copies
 *
 * The editor saves `draftFlow`. Only Publish copies it to `publishedFlow`,
 * which is the only thing the runtime reads. So a live bot can be edited all
 * afternoon without a customer meeting a half-built step, and a session that
 * started on version 3 keeps the version it started on in its log.
 *
 * ## Two published bots must never want the same message
 *
 * Publish refuses a keyword another live bot on the same channel already
 * answers, and a second catch-all bot for a channel. Otherwise which one runs
 * would depend on row order, and the owner would have no way to tell why.
 */

/** Channels a bot can run on, and the integration that provides each. */
export const BOT_CHANNELS = Object.freeze({
  WHATSAPP: { label: 'WhatsApp', integrationType: 'WHATSAPP' },
  WEB_WIDGET: { label: 'LiveChat', integrationType: 'WEBSITE_WIDGET' },
  // 2026-11-18: buttons and lists become inline buttons; see src/lib/telegram.js.
  TELEGRAM: { label: 'Telegram', integrationType: 'TELEGRAM' },
});

const SESSION_WINDOW_DAYS = 7;

/**
 * The Bots list.
 *
 * @param {string} tenantId
 * @param {{ search?: string, channel?: string, status?: string }} filters
 */
export async function listBots(tenantId, { search, channel, status } = {}) {
  const bots = await prisma.bot.findMany({
    where: {
      tenantId,
      deletedAt: null,
      ...(channel ? { channelType: channel } : {}),
      ...(status ? { status } : {}),
      ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
    },
    orderBy: { createdAt: 'asc' },
  });

  const since = new Date(Date.now() - SESSION_WINDOW_DAYS * 86_400_000);
  const counts = bots.length
    ? await prisma.botSession.groupBy({
        by: ['botId'],
        where: {
          tenantId,
          botId: { in: bots.map((bot) => bot.id) },
          startedAt: { gte: since },
          channel: { not: 'PLAYGROUND' },
        },
        _count: { _all: true },
      })
    : [];
  const sessionsByBot = new Map(counts.map((row) => [row.botId, row._count._all]));

  return bots.map((bot) => present(bot, { sessions7d: sessionsByBot.get(bot.id) ?? 0, withFlow: false }));
}

export async function getBot(tenantId, botId) {
  return present(await findBot(tenantId, botId), { withFlow: true });
}

/**
 * Create a bot with an empty flow.
 *
 * @param {object} params
 */
export async function createBot({ tenantId, userId, ...settings }) {
  const values = await normaliseSettings(tenantId, settings);

  const bot = await withLimitSlot(tenantId, 'bots', () =>
    runAsSystem('create a bot', () =>
      prisma.bot.create({
        data: { tenantId, createdById: userId ?? null, draftFlow: emptyFlow(), ...values },
      }),
    ),
  );

  await recordAudit({
    action: 'bot.created',
    entityType: 'Bot',
    entityId: bot.id,
    tenantId,
    after: { name: bot.name, channelType: bot.channelType },
  });

  log.info({ tenantId, botId: bot.id }, 'Created a bot');
  return present(bot, { withFlow: true });
}

/** Change a bot's settings: name, channel, triggers, wait time. */
export async function updateBot(tenantId, botId, settings) {
  const bot = await findBot(tenantId, botId);
  const values = await normaliseSettings(tenantId, { ...currentSettings(bot), ...settings });

  // Changing what starts a live bot must not collide with another live bot.
  if (bot.status === 'PUBLISHED') await assertNoCollision(tenantId, { ...bot, ...values });

  const updated = await runAsSystem('update a bot', () =>
    prisma.bot.update({ where: { id: bot.id }, data: values }),
  );
  return present(updated, { withFlow: true });
}

/** Save the editor's flow as the draft. A draft may be unfinished, never malformed. */
export async function saveFlow(tenantId, botId, flow) {
  const bot = await findBot(tenantId, botId);
  const problems = checkStructure(flow);
  if (problems.length > 0) {
    throw new ValidationError(
      problems.map((message) => ({ field: 'flow', message })),
      problems[0],
    );
  }

  const updated = await runAsSystem('save a bot flow', () =>
    prisma.bot.update({ where: { id: bot.id }, data: { draftFlow: cleanFlow(flow) } }),
  );
  return present(updated, { withFlow: true });
}

/**
 * Make the draft live.
 *
 * @returns the bot, or throws a ValidationError listing every unfinished step
 */
export async function publishBot(tenantId, botId) {
  const bot = await findBot(tenantId, botId);

  const problems = checkPublishable(bot.draftFlow);
  for (const node of bot.draftFlow.nodes) {
    if (
      node.data?.mediaKey &&
      (!ownedMediaKey(tenantId, node.data.mediaKey) ||
        MEDIA_TYPES[node.data.mimeType]?.kind !== node.data.mediaType)
    )
      {problems.push({
        nodeId: node.id,
        message: 'Upload a supported media file belonging to this workspace.',
      });}
  }
  if (bot.triggerType === 'KEYWORD' && bot.triggers.length === 0) {
    problems.unshift({ nodeId: null, message: 'Add at least one trigger phrase in the bot settings.' });
  }
  if (problems.length > 0) {
    // `field` is the step's id, so the editor can point at the step.
    throw new ValidationError(
      problems.map((problem) => ({ field: problem.nodeId ?? 'flow', message: problem.message })),
      'This bot is not ready to publish.',
    );
  }

  for (const node of bot.draftFlow.nodes.filter((step) => step.type === 'assign_conversation')) {
    const data = node.data;
    const ids = data.assigneeType === 'team' ? data.memberIds : [data.assigneeId];
    const count =
      data.assigneeType === 'bot'
        ? await prisma.agent.count({ where: { tenantId, deletedAt: null, id: { in: ids } } })
        : await prisma.tenantUser.count({
            where: { tenantId, deletedAt: null, status: 'ACTIVE', id: { in: ids } },
          });
    if (count !== ids.length)
      {throw new ValidationError(
        [{ field: node.id, message: 'Choose active assignees belonging to this workspace.' }],
        'This bot is not ready to publish.',
      );}
  }

  await assertNoCollision(tenantId, bot);

  const updated = await runAsSystem('publish a bot', () =>
    prisma.bot.update({
      where: { id: bot.id },
      data: {
        status: 'PUBLISHED',
        publishedFlow: bot.draftFlow,
        publishedAt: new Date(),
        version: { increment: 1 },
      },
    }),
  );
  // Phase 48.2: the live flow is stored data too (its size, as saved).
  await trackObject({
    tenantId,
    category: 'BOT_FLOW',
    contentClass: 'JSON',
    bytes: Buffer.byteLength(JSON.stringify(bot.draftFlow ?? {}), 'utf8'),
    ownerType: 'bot',
    ownerId: bot.id,
    name: bot.name,
  });

  await recordAudit({
    action: 'bot.published',
    entityType: 'Bot',
    entityId: bot.id,
    tenantId,
    after: { version: updated.version },
  });

  return present(updated, { withFlow: true });
}

/** Take a bot offline. Conversations it is in the middle of are let go. */
export async function unpublishBot(tenantId, botId) {
  const bot = await findBot(tenantId, botId);

  const updated = await runAsSystem('unpublish a bot', async () => {
    await stopSessions(tenantId, bot.id, 'The bot was unpublished.');
    return prisma.bot.update({ where: { id: bot.id }, data: { status: 'DRAFT' } });
  });

  await recordAudit({ action: 'bot.unpublished', entityType: 'Bot', entityId: bot.id, tenantId });
  return present(updated, { withFlow: true });
}

/** A copy, as a draft — never live, so it cannot collide with its original. */
export async function duplicateBot({ tenantId, userId, botId }) {
  const bot = await findBot(tenantId, botId);

  const copy = await withLimitSlot(tenantId, 'bots', () => runAsSystem('duplicate a bot', () =>
    prisma.bot.create({
      data: {
        tenantId,
        createdById: userId ?? null,
        ...currentSettings(bot),
        name: `${bot.name} (copy)`.slice(0, 80),
        draftFlow: bot.draftFlow,
      },
    }),
  ));
  return present(copy, { withFlow: false, sessions7d: 0 });
}

export async function deleteBot(tenantId, botId) {
  const bot = await findBot(tenantId, botId);

  await runAsSystem('delete a bot', async () => {
    await stopSessions(tenantId, bot.id, 'The bot was deleted.');
    await prisma.bot.update({ where: { id: bot.id }, data: { deletedAt: new Date(), status: 'DRAFT' } });
  });
  await releaseOwner('bot', bot.id);

  await recordAudit({
    action: 'bot.deleted',
    entityType: 'Bot',
    entityId: bot.id,
    tenantId,
    before: { name: bot.name },
  });
}

/** Recent runs, for the editor's Logs tab. */
export async function listSessions(tenantId, botId, { limit = 50, includeTests = false } = {}) {
  await findBot(tenantId, botId);

  const sessions = await prisma.botSession.findMany({
    where: { tenantId, botId, ...(includeTests ? {} : { channel: { not: 'PLAYGROUND' } }) },
    orderBy: { startedAt: 'desc' },
    take: limit,
  });

  return sessions.map((session) => ({
    id: session.id,
    channel: session.channel,
    contactId: session.contactId,
    contactName: session.contactName,
    status: session.status,
    botVersion: session.botVersion,
    error: session.error,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    updatedAt: session.updatedAt,
    variables: session.variables,
    log: session.log,
  }));
}

/**
 * What the Create Bot panel and the editor need to fill their pickers: the
 * channels this workspace has connected, and the teammates a conversation can
 * be assigned to.
 */
export async function botOptions(tenantId) {
  const [integrations, users, agents] = await Promise.all([
    prisma.integration.findMany({
      where: {
        tenantId,
        deletedAt: null,
        type: { in: Object.values(BOT_CHANNELS).map((c) => c.integrationType) },
      },
      select: { id: true, type: true, name: true, status: true, config: true },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.tenantUser.findMany({
      where: { tenantId, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, firstName: true, lastName: true, email: true },
      orderBy: { firstName: 'asc' },
    }),
    prisma.agent.findMany({
      where: { tenantId, deletedAt: null, purpose: 'CHAT' },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
  ]);

  return {
    agents,
    channelTypes: Object.entries(BOT_CHANNELS).map(([value, spec]) => ({ value, label: spec.label })),
    channels: integrations.map((integration) => ({
      id: integration.id,
      channelType: Object.keys(BOT_CHANNELS).find(
        (key) => BOT_CHANNELS[key].integrationType === integration.type,
      ),
      name:
        integration.config?.displayNumber ??
        (integration.config?.botUsername ? `@${integration.config.botUsername}` : integration.name),
      status: integration.status,
    })),
    assignees: users.map((user) => ({
      id: user.id,
      name: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email,
      email: user.email,
    })),
  };
}

// =============================================================================

async function findBot(tenantId, botId) {
  const bot = await prisma.bot.findFirst({ where: { id: botId, tenantId, deletedAt: null } });
  if (!bot) throw new NotFoundError('Bot');
  return bot;
}

function currentSettings(bot) {
  return {
    name: bot.name,
    channelType: bot.channelType,
    triggerType: bot.triggerType,
    triggers: bot.triggers,
    matchMode: bot.matchMode,
    allChannels: bot.allChannels,
    integrationIds: bot.integrationIds,
    completionWaitMinutes: bot.completionWaitMinutes,
  };
}

async function normaliseSettings(tenantId, settings) {
  const values = {
    name: String(settings.name ?? '').trim(),
    channelType: settings.channelType,
    triggerType: settings.triggerType ?? 'KEYWORD',
    // De-duplicated as the runtime compares them, so "Hi" and "hi " are one trigger.
    triggers: dedupe(settings.triggers ?? []),
    matchMode: settings.matchMode === 'contains' ? 'contains' : 'exact',
    allChannels: settings.allChannels ?? true,
    integrationIds: settings.allChannels === false ? [...new Set(settings.integrationIds ?? [])] : [],
    completionWaitMinutes: settings.completionWaitMinutes ?? 1,
  };

  if (!BOT_CHANNELS[values.channelType]) {
    throw new ValidationError([{ field: 'channelType', message: 'Choose a channel type.' }]);
  }

  if (!values.allChannels) {
    if (values.integrationIds.length === 0) {
      throw new ValidationError([{ field: 'integrationIds', message: 'Choose at least one channel.' }]);
    }
    // Only this workspace's channels, and only of the chosen type.
    const owned = await prisma.integration.count({
      where: {
        tenantId,
        deletedAt: null,
        id: { in: values.integrationIds },
        type: BOT_CHANNELS[values.channelType].integrationType,
      },
    });
    if (owned !== values.integrationIds.length) {
      throw new ValidationError([
        { field: 'integrationIds', message: 'One of those channels is not available.' },
      ]);
    }
  }

  return values;
}

function dedupe(triggers) {
  const seen = new Set();
  const result = [];
  for (const trigger of triggers) {
    const text = String(trigger ?? '').trim();
    const key = norm(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

/** Refuse a live bot that would compete with another for the same messages. */
async function assertNoCollision(tenantId, bot) {
  const others = await prisma.bot.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: 'PUBLISHED',
      channelType: bot.channelType,
      id: { not: bot.id },
    },
    select: {
      id: true,
      name: true,
      triggerType: true,
      triggers: true,
      allChannels: true,
      integrationIds: true,
    },
  });

  const overlaps = (other) =>
    bot.allChannels ||
    other.allChannels ||
    other.integrationIds.some((id) => bot.integrationIds.includes(id));

  for (const other of others.filter(overlaps)) {
    if (bot.triggerType === 'DEFAULT' && other.triggerType === 'DEFAULT') {
      throw new ConflictError(
        `"${other.name}" is already the default bot on this channel. Unpublish it first.`,
      );
    }
    if (bot.triggerType === 'KEYWORD' && other.triggerType === 'KEYWORD') {
      const mine = new Set(bot.triggers.map(norm));
      const shared = other.triggers.find((trigger) => mine.has(norm(trigger)));
      if (shared) {
        throw new ConflictError(`"${other.name}" already starts on "${shared}". Use a different trigger.`);
      }
    }
  }
}

async function stopSessions(tenantId, botId, reason) {
  await prisma.botSession.updateMany({
    where: { tenantId, botId, status: 'ACTIVE' },
    data: {
      status: 'STOPPED',
      endedAt: new Date(),
      error: reason,
      waitingNodeId: null,
      delayNodeId: null,
      resumeAt: null,
    },
  });
}

/** Only what the editor draws: no stray keys from the canvas library. */
function cleanFlow(flow) {
  return {
    nodes: flow.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      position: {
        x: Math.round(Number(node.position?.x) || 0),
        y: Math.round(Number(node.position?.y) || 0),
      },
      data: node.data ?? {},
    })),
    edges: flow.edges.map((edge) => ({
      id: edge.id ?? `${edge.source}:${edge.sourceHandle ?? 'next'}->${edge.target}`,
      source: edge.source,
      sourceHandle: edge.sourceHandle ?? 'next',
      target: edge.target,
    })),
  };
}

function present(bot, { sessions7d, withFlow }) {
  const draft = JSON.stringify(bot.draftFlow ?? null);
  return {
    id: bot.id,
    name: bot.name,
    channelType: bot.channelType,
    channelLabel: BOT_CHANNELS[bot.channelType]?.label ?? bot.channelType,
    triggerType: bot.triggerType,
    triggers: bot.triggers,
    matchMode: bot.matchMode,
    allChannels: bot.allChannels,
    integrationIds: bot.integrationIds,
    completionWaitMinutes: bot.completionWaitMinutes,
    status: bot.status,
    version: bot.version,
    publishedAt: bot.publishedAt,
    // "Republish" in the editor: the draft has moved on from what is live.
    hasUnpublishedChanges: bot.status !== 'PUBLISHED' || draft !== JSON.stringify(bot.publishedFlow ?? null),
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
    ...(sessions7d !== undefined ? { sessions7d } : {}),
    ...(withFlow ? { flow: bot.draftFlow } : {}),
  };
}
