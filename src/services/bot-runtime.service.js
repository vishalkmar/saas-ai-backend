import { formAnswer, validateInput, checkAdvancedNode } from '../lib/bot-input.js';
import {
  LIMITS,
  NODE_TYPES,
  checkPublishable,
  CONTACT_FIELDS,
  delaySeconds,
  evaluateCondition,
  interpolate,
  matchTrigger,
  norm,
} from '../lib/bot-flow.js';
import {
  choiceMessage,
  dateMessage,
  dateRetryText,
  ratingMessage,
  readChoice,
  readDate,
  readRating,
  todayIn,
} from '../lib/bot-ask.js';
import { executeApiCall, mapResponse } from '../lib/bot-http.js';
import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runWithContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { ensureConversation as openConversationFor, recordMessage } from './conversation-store.js';
import { withCredentials } from './integration.service.js';
import { sendMessage, uploadBotMedia } from './whatsapp.service.js';
import { ownedMediaKey, MEDIA_TYPES } from './bot-assets.service.js';
import { storage } from '../lib/storage.js';
import { ValidationError } from '../lib/errors.js';
import { recordUsage } from './usage.service.js';

const log = createLogger('bot-runtime');

/**
 * Running bots (Phase 38).
 *
 * ## Where a bot sits
 *
 * A message from a channel reaches `handleInbound` *before* the AI agent. If
 * the contact is part-way through a bot, the message is their answer. If not,
 * and it matches a live bot's trigger, that bot starts. Otherwise the bot layer
 * says "not mine" and the agent answers exactly as it did before bots existed —
 * a workspace with no bots behaves identically.
 *
 * ## A run is a walk, and it stops for two reasons
 *
 * From the step it is on, the runtime follows the connection leaving the
 * outlet the step chose ("next", "success", "btn:yes"…) and does the next step.
 * It stops when a step **waits** — a question waiting for an answer, a Delay
 * sleeping — and saves where it is. The next message (or the clock) picks it up.
 * A step with nothing connected ends the session as COMPLETED.
 *
 * ## Messages are channel-neutral
 *
 * Steps produce `{ type: 'buttons', body, buttons }` and the like. A transport
 * turns them into a channel's own format — Meta's Graph API for WhatsApp, a
 * log entry for the editor's test chat — and each is also stored on the
 * conversation, so the inbox shows what the bot said.
 *
 * ## Two messages at once
 *
 * Every resume *claims* the step it resumes with a conditional update. Two
 * deliveries racing for the same waiting question both try; one wins, and the
 * other is recorded without being acted on — never answered twice.
 */

const TEST_CHANNEL = 'PLAYGROUND';

/** Steps with an "On Failure" outlet for a message that could not be sent. */
const SEND_STEPS = new Set(['send_text', 'send_media', 'send_template', 'send_cta_url', 'send_location']);

/** Delays shorter than this are also timed in-process, so a 10-second pause is not a minute. */
const IN_PROCESS_DELAY_MS = 5 * 60_000;

/**
 * Offer a message to the bots.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {'WHATSAPP'|'WEB_WIDGET'|'TELEGRAM'} params.channel
 * @param {object} [params.integration]  the channel row the message arrived on
 * @param {string|null} [params.agentId] who owns the conversation
 * @param {{ id: string, name?: string|null }} params.contact
 * @param {{ text?: string, replyId?: string|null, type?: string, location?: object, media?: object,
 *   externalId?: string }} params.message
 * @returns {Promise<{ handled: boolean, sessionId?: string, conversationId?: string|null }>}
 */
export async function handleInbound({ tenantId, channel, integration, agentId, contact, message }) {
  let session = await prisma.botSession.findFirst({
    where: { tenantId, channel, contactId: contact.id, status: 'ACTIVE' },
    orderBy: { startedAt: 'desc' },
    include: { bot: true },
  });

  session = await dropIfStale(session);

  // A trigger phrase restarts — unless the message is a tap on the question
  // being asked, which is an answer however it is worded.
  const tapped = Boolean(message.replyId) && Boolean(session?.waitingNodeId);
  const starting = tapped
    ? null
    : await findBotFor({
        tenantId,
        channel,
        integrationId: integration?.id,
        text: message.text,
        hasSession: Boolean(session),
      });

  if (session && !starting) {
    const conversationId = session.conversationId;
    await recordInbound(tenantId, conversationId, message);
    await resume(session, { kind: 'message', message });
    return { handled: true, sessionId: session.id, conversationId };
  }

  if (!starting) return { handled: false };

  if (session) {
    await endSession(session, 'STOPPED', `Restarted by the trigger for "${starting.name}".`);
  }

  const conversationId = await ensureConversation({ tenantId, agentId, channel, contact });
  await recordInbound(tenantId, conversationId, message);

  const created = await startSession({
    tenantId,
    bot: starting,
    channel,
    integrationId: integration?.id ?? null,
    contact,
    conversationId,
    text: message.text,
  });

  return { handled: true, sessionId: created.id, conversationId };
}

/**
 * The editor's test chat: run the *draft* flow with no channel and no
 * conversation, every outgoing message kept in the session log for the
 * simulator to show.
 */
export async function startTestSession({ tenantId, botId, userId, text }) {
  const bot = await prisma.bot.findFirst({ where: { id: botId, tenantId, deletedAt: null } });
  if (!bot) return null;

  const problems = checkPublishable(bot.draftFlow);
  if (problems.length)
    throw new ValidationError(
      problems.map((problem) => ({ field: problem.nodeId, message: problem.message })),
      'Complete the flow before testing.',
    );

  // One test run per person per bot: starting again ends the last one.
  await runAsSystem('end previous bot test runs', () =>
    prisma.botSession.updateMany({
      where: { tenantId, botId, channel: TEST_CHANNEL, contactId: `test:${userId}`, status: 'ACTIVE' },
      data: {
        status: 'STOPPED',
        endedAt: new Date(),
        waitingNodeId: null,
        delayNodeId: null,
        resumeAt: null,
      },
    }),
  );

  // The draft, not what is live — the point is to try what was just drawn.
  const testBot = { ...bot, publishedFlow: bot.draftFlow, version: 0 };
  return startSession({
    tenantId,
    bot: testBot,
    channel: TEST_CHANNEL,
    integrationId: null,
    contact: { id: `test:${userId}`, name: 'Test user' },
    conversationId: null,
    text: text ?? '',
  });
}

/** A reply typed into the test chat. */
export async function replyToTestSession({ tenantId, botId, sessionId, message }) {
  const session = await prisma.botSession.findFirst({
    where: { id: sessionId, botId, tenantId, channel: TEST_CHANNEL },
    include: { bot: true },
  });
  if (!session) return null;

  if (session.status === 'ACTIVE') {
    await appendLog(session.id, tenantId, [
      { kind: 'in', text: message.text ?? '', replyId: message.replyId ?? null },
    ]);
    await resume(
      { ...session, bot: { ...session.bot, publishedFlow: session.bot.draftFlow } },
      { kind: 'message', message },
    );
  }
  return getTestSession(tenantId, botId, sessionId);
}

export async function getTestSession(tenantId, botId, sessionId) {
  return prisma.botSession.findFirst({
    where: { id: sessionId, botId, tenantId, channel: TEST_CHANNEL },
    select: {
      id: true,
      status: true,
      variables: true,
      log: true,
      error: true,
      waitingNodeId: true,
      resumeAt: true,
      expiresAt: true,
    },
  });
}

/**
 * A person took over the conversation: whatever bot is running in it stops.
 * Called by the inbox when somebody intervenes.
 */
export async function stopForConversation(tenantId, conversationId, reason = 'A teammate took over.') {
  await runAsSystem('stop bots in a conversation', () =>
    prisma.botSession.updateMany({
      where: { tenantId, conversationId, status: 'ACTIVE' },
      data: {
        status: 'STOPPED',
        endedAt: new Date(),
        error: reason,
        waitingNodeId: null,
        delayNodeId: null,
        resumeAt: null,
      },
    }),
  );
}

/**
 * Wake Delay steps that are due (the per-minute job).
 *
 * The in-process timer handles short delays on the instance that set them;
 * this is what makes a delay survive a deploy, and what runs the long ones.
 */
export async function runDueDelays({ limit = 100 } = {}) {
  const due = await runAsSystem('find bot sessions to wake', () =>
    prisma.botSession.findMany({
      where: { status: 'ACTIVE', resumeAt: { lte: new Date() }, delayNodeId: { not: null } },
      orderBy: { resumeAt: 'asc' },
      take: limit,
      select: { id: true, tenantId: true },
    }),
  );

  let resumed = 0;
  for (const { id, tenantId } of due) {
    const ok = await runWithContext({ tenantId, actorType: 'SYSTEM', requestId: `bot-delay:${id}` }, () =>
      wakeDelay(tenantId, id),
    ).catch((error) => {
      log.error({ err: error, sessionId: id }, 'Failed to wake a bot delay');
      return false;
    });
    if (ok) resumed += 1;
  }

  // Sessions waiting for an answer that never came.
  const expired = await runAsSystem('find unanswered bot sessions', () =>
    prisma.botSession.findMany({
      where: { status: 'ACTIVE', waitingNodeId: { not: null }, expiresAt: { lt: new Date() } },
      take: limit,
      include: { bot: true },
    }),
  );
  for (const session of expired) {
    await runWithContext(
      { tenantId: session.tenantId, actorType: 'SYSTEM', requestId: `bot-timeout:${session.id}` },
      () => expireQuestion(session),
    );
  }

  return { due: due.length, resumed, expired: expired.length };
}

// =============================================================================
//  Starting and resuming
// =============================================================================

async function findBotFor({ tenantId, channel, integrationId, text, hasSession }) {
  if (channel === TEST_CHANNEL) return null;

  const bots = await prisma.bot.findMany({
    where: { tenantId, channelType: channel, status: 'PUBLISHED', deletedAt: null },
  });

  const eligible = bots.filter(
    (bot) =>
      bot.publishedFlow && (bot.allChannels || (integrationId && bot.integrationIds.includes(integrationId))),
  );

  // The most specific trigger wins: "price of oman tour" beats "price".
  let best = null;
  let bestScore = 0;
  for (const bot of eligible.filter((candidate) => candidate.triggerType === 'KEYWORD')) {
    const score = matchTrigger(bot, text);
    if (score > bestScore) {
      best = bot;
      bestScore = score;
    }
  }
  if (best) return best;

  // The catch-all never interrupts a bot already talking to this contact.
  if (hasSession) return null;
  return eligible.find((bot) => bot.triggerType === 'DEFAULT') ?? null;
}

async function startSession({ tenantId, bot, channel, integrationId, contact, conversationId, text }) {
  const session = await runAsSystem('start a bot session', () =>
    prisma.botSession.create({
      data: {
        tenantId,
        botId: bot.id,
        channel,
        integrationId,
        contactId: contact.id,
        contactName: contact.name ?? null,
        conversationId,
        botVersion: bot.version,
        variables: { trigger: String(text ?? '').slice(0, 500) },
        log: [
          ...(channel === TEST_CHANNEL && text ? [{ kind: 'in', text, at: new Date().toISOString() }] : []),
          { kind: 'start', at: new Date().toISOString(), text: String(text ?? '').slice(0, 500) },
        ],
      },
    }),
  );

  // The editor's test chat is the customer trying their own flow, not usage.
  if (channel !== TEST_CHANNEL) {
    await recordUsage({
      tenantId,
      metric: 'BOT_SESSIONS',
      quantity: 1,
      feature: 'BOT',
      channel: String(channel ?? '').toLowerCase() || undefined,
      actorType: 'END_USER',
      resourceType: 'bot',
      resourceId: bot.id,
      conversationId,
      idempotencyKey: `bot-session:${session.id}`,
    });
  }

  const flow = bot.publishedFlow;
  const start = flow.nodes.find((node) => node.type === 'start');
  await walk({ ...session, bot }, { from: start.id, handle: 'next' });
  return session;
}

/**
 * Pick a session up again.
 *
 * @param {object} session  with `bot` included
 * @param {{ kind: 'message', message: object } | { kind: 'delay' }} event
 */
async function resume(session, event) {
  try {
    await resumeStep(session, event);
  } catch (error) {
    await endSession(session, 'FAILED', error.message.slice(0, 500));
    await appendLog(session.id, session.tenantId, [
      { kind: 'error', nodeId: session.waitingNodeId, message: error.message.slice(0, 500) },
    ]);
    log.warn({ err: error, sessionId: session.id }, 'Failed to resume a bot question');
  }
}

async function resumeStep(session, event) {
  const flow = session.bot.publishedFlow;
  const nodes = new Map(flow.nodes.map((node) => [node.id, node]));

  // --- a message while a Delay sleeps: the "On interrupt" outlet, if drawn ----
  if (event.kind === 'message' && session.delayNodeId) {
    const delayNode = nodes.get(session.delayNodeId);
    const hasInterrupt = flow.edges.some(
      (edge) => edge.source === delayNode?.id && edge.sourceHandle === 'interrupt',
    );
    if (!hasInterrupt) return; // keep sleeping; the message is on the conversation

    const claimed = await claim(
      session,
      { delayNodeId: session.delayNodeId },
      { delayNodeId: null, resumeAt: null },
    );
    if (!claimed) return;
    await walk(session, {
      from: delayNode.id,
      handle: 'interrupt',
      set: { lastMessage: event.message.text ?? '' },
    });
    return;
  }

  // --- an answer to a question ------------------------------------------------
  if (event.kind === 'message' && session.waitingNodeId) {
    const node = nodes.get(session.waitingNodeId);
    if (!node) {
      await endSession(session, 'FAILED', 'The step this session was waiting on no longer exists.');
      return;
    }

    if (session.expiresAt && new Date(session.expiresAt) <= new Date()) {
      await expireQuestion(session);
      return;
    }
    if (node.type === 'send_form') {
      await resumeForm(session, node, event.message);
      return;
    }
    const scope = {
      ...(session.variables ?? {}),
      contact: { name: session.contactName ?? '', phone: session.contactId },
    };
    const outcome = readAnswer(node, event.message, scope);
    if (outcome.retry && node.data?.attempts != null) {
      await invalidAnswer(session, node);
      return;
    }
    const hasOutlet = (handle) =>
      flow.edges.some((edge) => edge.source === node.id && edge.sourceHandle === handle);

    if (!outcome.handle || (outcome.retry && !hasOutlet(outcome.handle))) {
      // Not an answer this question accepts, and no outlet for that: ask again.
      await deliver(session, node, retryMessage(node, session));
      await appendLog(session.id, session.tenantId, [{ kind: 'retry', nodeId: node.id }]);
      return;
    }

    const claimed = await claim(
      session,
      { waitingNodeId: node.id },
      { waitingNodeId: null, expiresAt: null },
    );
    if (!claimed) return;

    const set = { lastMessage: event.message.text ?? '', __bot: null };
    if (outcome.value !== undefined && node.data?.variable) set[node.data.variable] = outcome.value;
    await walk(session, { from: node.id, handle: outcome.handle, set });
  }
}

async function wakeDelay(tenantId, sessionId) {
  const session = await prisma.botSession.findFirst({
    where: { id: sessionId, tenantId, status: 'ACTIVE' },
    include: { bot: true },
  });
  if (!session?.delayNodeId || !session.resumeAt || session.resumeAt > new Date()) return false;

  const testing = session.channel === TEST_CHANNEL;
  const bot = testing ? { ...session.bot, publishedFlow: session.bot.draftFlow } : session.bot;
  if (!bot.publishedFlow || (!testing && (bot.status !== 'PUBLISHED' || bot.deletedAt))) {
    await endSession(session, 'STOPPED', 'The bot is no longer live.');
    return false;
  }

  const claimed = await claim(
    session,
    { delayNodeId: session.delayNodeId },
    { delayNodeId: null, resumeAt: null },
  );
  if (!claimed) return false;

  await walk({ ...session, bot }, { from: session.delayNodeId, handle: 'complete' });
  return true;
}

/** Take a waiting step for this process, or learn another got there first. */
async function claim(session, expected, release) {
  const { count } = await runAsSystem('claim a bot step', () =>
    prisma.botSession.updateMany({
      where: {
        id: session.id,
        tenantId: session.tenantId,
        status: 'ACTIVE',
        ...expected,
        ...(expected.waitingNodeId ? { variables: { equals: session.variables ?? {} } } : {}),
      },
      data: release,
    }),
  );
  return count === 1;
}

/**
 * Walk the flow from an outlet until a step waits or the flow ends.
 *
 * @param {object} session
 * @param {{ from: string, handle: string, set?: object }} position
 */
async function walk(session, position) {
  // Everything a flow does — AI answers, API calls — is the bot's usage (Phase 48.1).
  return withMetering(
    {
      tenantId: session.tenantId,
      feature: 'BOT',
      channel: session.channel === TEST_CHANNEL ? 'bot_test' : String(session.channel ?? '').toLowerCase() || undefined,
      resourceType: 'bot',
      resourceId: session.botId ?? session.bot?.id,
    },
    () => walkSteps(session, position),
  );
}

async function walkSteps(session, { from, handle, set = {} }) {
  const flow = session.bot.publishedFlow;
  const nodes = new Map(flow.nodes.map((node) => [node.id, node]));
  const variables = { ...(session.variables ?? {}), ...set };
  const entries = [];
  const scopeOf = () => ({
    ...variables,
    contact: { id: session.contactId, name: session.contactName ?? '', phone: session.contactId },
  });

  /*
   * The steps still to run, in order. One outlet may lead to several steps:
   * they run top to bottom as drawn, and each branch runs to its end (through
   * any question or delay) before the next one starts. Branches waiting their
   * turn are kept in `variables.__pending` while the session waits.
   */
  const targetsOf = (nodeId, outletId) =>
    flow.edges
      .filter((edge) => edge.source === nodeId && (edge.sourceHandle ?? 'next') === outletId)
      .map((edge) => nodes.get(edge.target))
      .filter(Boolean)
      .sort((a, b) => (a.position?.y ?? 0) - (b.position?.y ?? 0))
      .map((node) => node.id);

  let queue = [...targetsOf(from, handle), ...(variables.__pending ?? [])];
  delete variables.__pending;
  let current = from;

  try {
    for (let steps = 0; ; steps += 1) {
      if (steps >= LIMITS.stepsPerRun) {
        throw new Error(
          `Stopped after ${LIMITS.stepsPerRun} steps without waiting — the flow probably loops.`,
        );
      }

      const node = queue.length > 0 ? nodes.get(queue.shift()) : null;

      if (!node) {
        if (queue.length > 0) continue; // a step that no longer exists
        entries.push({ kind: 'end', from: current });
        await save(session, { variables, entries, status: 'COMPLETED' });
        return;
      }
      current = node.id;

      const scope = scopeOf();
      let result;
      try {
        result = await runStep(session, node, scope, variables);
      } catch (error) {
        // A send that failed takes its "On Failure" path when one is drawn.
        if (!SEND_STEPS.has(node.type) || targetsOf(node.id, 'failure').length === 0) throw error;
        variables.lastError = String(error.message ?? 'The message could not be sent.').slice(0, 500);
        result = { handle: 'failure', detail: { error: variables.lastError } };
      }
      entries.push({
        kind: 'step',
        nodeId: node.id,
        type: node.type,
        handle: result.handle,
        ...(result.detail ?? {}),
      });
      if (result.stop) {
        entries.push({ kind: 'end', from: node.id, reason: 'Conversation assigned for human replies.' });
        await save(session, { variables, entries, status: 'COMPLETED' });
        return;
      }

      if (result.wait) {
        /*
         * Saved *before* the question goes out. The other way round, a quick
         * tap could arrive while the session did not yet say it was waiting,
         * and the answer would be dropped.
         */
        if (queue.length > 0) variables.__pending = queue;
        await save(session, { variables, entries, ...result.wait });
        if (result.ask) {
          try {
            await deliver(session, node, result.ask);
          } catch (error) {
            await endSession(session, 'FAILED', error.message.slice(0, 500));
            await appendLog(session.id, session.tenantId, [
              { kind: 'error', nodeId: node.id, message: error.message },
            ]);
            log.warn({ err: error, sessionId: session.id }, 'A bot question could not be sent');
            return;
          }
        }
        if (result.wait.resumeAt) scheduleWake(session.tenantId, session.id, result.wait.resumeAt);
        return;
      }

      // Depth first: this step's next steps run before branches already waiting.
      queue = [...targetsOf(node.id, result.handle), ...queue];
    }
  } catch (error) {
    log.warn({ err: error, sessionId: session.id, botId: session.botId }, 'A bot session failed');
    entries.push({ kind: 'error', nodeId: current, message: error.message });
    await save(session, { variables, entries, status: 'FAILED', error: error.message.slice(0, 500) });
  }
}

/**
 * Do one step.
 *
 * @returns {Promise<{ handle?: string, wait?: object, detail?: object }>}
 */
async function runStep(session, node, scope, variables) {
  const data = node.data ?? {};
  const text = (value) => interpolate(String(value ?? ''), scope);

  switch (node.type) {
    case 'send_text':
      await deliver(session, node, { type: 'text', text: text(data.text) });
      return { handle: 'next' };

    case 'send_media':
      await deliver(session, node, {
        type: 'media',
        mediaType: data.mediaType,
        url: text(data.url),
        mediaKey: data.mediaKey,
        mimeType: data.mimeType,
        caption: data.mediaType === 'audio' ? '' : text(data.caption ?? data.description),
        filename: text(data.filename),
      });
      if (data.mediaType === 'audio' && text(data.caption ?? data.description).trim()) {
        await deliver(session, node, { type: 'text', text: text(data.caption ?? data.description) });
      }
      return { handle: 'next' };

    case 'send_template':
      await deliver(session, node, {
        type: 'template',
        template: data.template,
        language: data.language || 'en',
        variables: (data.variables ?? []).map((value) => text(value)),
      });
      return { handle: 'next' };

    case 'send_cta_url':
      await deliver(session, node, {
        type: 'cta_url',
        header: text(data.header),
        body: text(data.body),
        footer: text(data.footer),
        buttonText: text(data.buttonText),
        url: text(data.url),
      });
      return { handle: 'next' };

    case 'send_location':
      await deliver(session, node, {
        type: 'location',
        latitude: Number(data.latitude),
        longitude: Number(data.longitude),
        name: text(data.name),
        address: text(data.address),
      });
      return { handle: 'next' };

    case 'send_form':
    case 'ask_text':
    case 'ask_media':
    case 'ask_button':
    case 'ask_list':
    case 'ask_location':
    case 'ask_choice':
    case 'ask_date':
    case 'ask_rating':
      variables.__bot = { nodeId: node.id, attempts: 0, formIndex: -1, answers: {} };
      return {
        handle: null,
        // Sent by `walk` once the session says it is waiting.
        ask: questionMessage(node, scope),
        wait: {
          waitingNodeId: node.id,
          expiresAt: questionExpiry(session, node),
        },
      };

    case 'condition': {
      const passed = evaluateCondition(data, scope);
      return { handle: passed ? 'true' : 'false' };
    }

    case 'delay': {
      const seconds = Math.min(delaySeconds(data), LIMITS.delaySeconds);
      return {
        handle: null,
        wait: { delayNodeId: node.id, resumeAt: new Date(Date.now() + Math.max(1, seconds) * 1000) },
        detail: { seconds },
      };
    }

    case 'api_call': {
      const result = await executeApiCall(data, scope);
      Object.assign(variables, mapResponse(result, data.responseMappings), { apiStatus: result.status });
      return {
        handle: result.ok ? 'success' : 'failure',
        detail: {
          status: result.status,
          durationMs: result.durationMs,
          error: result.error,
          request: result.request,
        },
      };
    }

    case 'assign_conversation':
      await onConversation(session, async (conversationId) => {
        if (data.assigneeType === 'bot') {
          const agent = await prisma.agent.findFirst({
            where: { id: data.assigneeId, tenantId: session.tenantId, deletedAt: null },
            select: { id: true },
          });
          if (!agent) throw new Error('The assigned AI bot is no longer available.');
          const conversation = await prisma.conversation.findFirst({
            where: { id: conversationId, tenantId: session.tenantId },
            select: { endUserMeta: true },
          });
          await runAsSystem('bot assigns an AI agent', () =>
            prisma.conversation.update({
              where: { id: conversationId },
              data: {
                agentId: agent.id,
                assignedToId: null,
                humanTakeover: false,
                endUserMeta: { ...(conversation?.endUserMeta ?? {}), botAssignedAgentId: agent.id },
              },
            }),
          );
          return;
        }
        let assigneeId = data.assigneeId;
        if (data.assigneeType === 'team') {
          const members = await prisma.tenantUser.findMany({
            where: {
              tenantId: session.tenantId,
              deletedAt: null,
              status: 'ACTIVE',
              id: { in: data.memberIds ?? [] },
            },
            select: { id: true },
            orderBy: { id: 'asc' },
          });
          if (!members.length) throw new Error('This team has no active members.');
          const workloads = await prisma.conversation.groupBy({
            by: ['assignedToId'],
            where: {
              tenantId: session.tenantId,
              status: 'OPEN',
              assignedToId: { in: members.map((member) => member.id) },
            },
            _count: { _all: true },
          });
          const count = new Map(workloads.map((row) => [row.assignedToId, row._count._all]));
          assigneeId = members.sort((a, b) => (count.get(a.id) ?? 0) - (count.get(b.id) ?? 0))[0].id;
        }
        const user = await prisma.tenantUser.findFirst({
          where: { id: assigneeId, tenantId: session.tenantId, deletedAt: null, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!user) throw new Error('The teammate this step assigns to no longer exists.');
        await runAsSystem('bot assigns a conversation', () =>
          prisma.conversation.update({
            where: { id: conversationId },
            data: { assignedToId: user.id, humanTakeover: data.pauseBot === true },
          }),
        );
      });
      return { handle: 'next', stop: data.assigneeType !== 'bot' && data.pauseBot === true };

    case 'unassign_conversation':
      await onConversation(session, (conversationId) =>
        runAsSystem('bot unassigns a conversation', () =>
          prisma.conversation.update({ where: { id: conversationId }, data: { assignedToId: null } }),
        ),
      );
      return { handle: 'next' };

    case 'resolve_conversation':
      await onConversation(session, (conversationId) =>
        runAsSystem('bot resolves a conversation', () =>
          prisma.conversation.update({
            where: { id: conversationId },
            data: { status: 'CLOSED', endedAt: new Date() },
          }),
        ),
      );
      return { handle: 'next' };

    case 'add_note':
      await onConversation(session, (conversationId) =>
        runAsSystem('bot adds a note', () =>
          prisma.conversationNote.create({
            data: {
              tenantId: session.tenantId,
              conversationId,
              source: 'bot',
              body: text(data.note).slice(0, 5000),
            },
          }),
        ),
      );
      return { handle: 'next' };

    case 'update_contact': {
      const updates = {};
      for (const field of data.fields ?? []) {
        if (!field?.field) continue;
        updates[field.field] = text(field.value).slice(0, 500);
      }
      await onConversation(session, async (conversationId) => {
        const conversation = await prisma.conversation.findFirst({
          where: { id: conversationId, tenantId: session.tenantId },
          select: { endUserMeta: true },
        });
        const meta = { ...(conversation?.endUserMeta ?? {}) };
        const custom = { ...(meta.fields ?? {}) };
        let name;
        for (const [key, value] of Object.entries(updates)) {
          if (key === 'name') name = value;
          else if (CONTACT_FIELDS.includes(key)) meta[key] = value;
          else custom[key] = value;
        }
        meta.fields = custom;
        await runAsSystem('bot updates a contact', () =>
          prisma.conversation.update({
            where: { id: conversationId },
            data: { endUserMeta: meta, ...(name ? { endUserName: name } : {}) },
          }),
        );
      });
      Object.assign(
        variables,
        Object.fromEntries(Object.entries(updates).map(([key, value]) => [`contact_${key}`, value])),
      );
      return { handle: 'next', detail: { fields: Object.keys(updates) } };
    }

    default:
      if (!NODE_TYPES[node.type]) throw new Error(`Unknown step "${node.type}".`);
      return { handle: 'next' };
  }
}

/** The actions need a conversation; the test chat has none, so they are only logged there. */
async function onConversation(session, fn) {
  if (!session.conversationId) return;
  await fn(session.conversationId);
}

// =============================================================================
//  Questions and answers
// =============================================================================

/**
 * "Today" for a date question, in the platform's business time zone. A
 * bot's date picks and "tomorrow" must match the calendar the contact is
 * looking at, not the server's UTC.
 */
function botToday() {
  return todayIn(env.SCHEDULER_TIMEZONE);
}

function questionMessage(node, scope) {
  const data = node.data ?? {};
  const text = (value) => interpolate(String(value ?? ''), scope);

  switch (node.type) {
    case 'send_form':
      return {
        type: 'buttons',
        header: text(data.header),
        body: text(data.body),
        footer: text(data.footer),
        buttons: [{ id: 'form_start', title: text(data.buttonText) }],
      };
    case 'ask_button':
      return {
        type: 'buttons',
        header: data.headerType === 'none' ? '' : text(data.header),
        headerType: data.headerType || 'text',
        headerUrl: text(data.headerUrl),
        body: text(data.body),
        footer: text(data.footer),
        buttons: (data.buttons ?? []).map((button) => ({ id: button.id, title: text(button.title) })),
      };
    case 'ask_list':
      return {
        type: 'list',
        header: text(data.header),
        body: text(data.body),
        footer: text(data.footer),
        buttonText: text(data.buttonText),
        sectionTitle: text(data.sectionTitle),
        items: (data.items ?? []).map((item) => ({
          id: item.id,
          title: text(item.title),
          description: text(item.description),
          section: text(item.section || data.sectionTitle || 'Options'),
        })),
      };
    case 'ask_location':
      return { type: 'location_request', body: text(data.question) };
    case 'ask_choice':
      return choiceMessage(data, text);
    case 'ask_date':
      return dateMessage(data, text, botToday());
    case 'ask_rating':
      return ratingMessage(data, text);
    case 'ask_media':
      return { type: 'text', text: text(data.question), expectsMedia: true };
    default:
      return { type: 'text', text: text(data.question) };
  }
}

/**
 * What an incoming message means to the question waiting for it.
 *
 * @returns {{ handle: string|null, value?: unknown, retry?: boolean }}
 */
function readAnswer(node, message, scope = {}) {
  const data = node.data ?? {};
  const typed = norm(message.text);

  switch (node.type) {
    case 'ask_button': {
      const button = (data.buttons ?? []).find(
        (candidate) =>
          candidate.id === message.replyId || (typed && norm(interpolate(candidate.title, scope)) === typed),
      );
      return button
        ? { handle: `btn:${button.id}`, value: interpolate(button.title, scope) }
        : { handle: 'fallback', value: message.text, retry: true };
    }
    case 'ask_list': {
      const item = (data.items ?? []).find(
        (candidate) =>
          candidate.id === message.replyId || (typed && norm(interpolate(candidate.title, scope)) === typed),
      );
      return item
        ? { handle: `item:${item.id}`, value: interpolate(item.title, scope) }
        : { handle: 'fallback', value: message.text, retry: true };
    }
    case 'ask_choice':
      return readChoice(data, message, (value) => interpolate(String(value ?? ''), scope));
    case 'ask_date':
      return readDate(data, message, botToday());
    case 'ask_rating':
      return readRating(data, message);
    case 'ask_media':
      return validateInput('media', message, data)
        ? { handle: 'next', value: message.media }
        : { handle: 'invalid', retry: true };
    case 'ask_location':
      return validateInput('location', message)
        ? { handle: 'next', value: message.location }
        : { handle: 'invalid', retry: true };
    case 'ask_text':
    default:
      return validateInput(data.validation, message, data)
        ? { handle: 'next', value: String(message.text).trim().slice(0, LIMITS.variableValue) }
        : { handle: 'invalid', retry: true };
  }
}

function retryMessage(node, session) {
  const data = node.data ?? {};
  const scope = {
    ...(session.variables ?? {}),
    contact: { name: session.contactName ?? '', phone: session.contactId },
  };
  if (['send_form', 'ask_button', 'ask_list', 'ask_choice', 'ask_date', 'ask_rating'].includes(node.type)) {
    const state = session.variables?.__bot;
    const message =
      node.type === 'send_form' && state?.formIndex >= 0
        ? formQuestion(node, state, session)
        : questionMessage(node, scope);
    const key = message.type === 'text' ? 'text' : 'body';
    return {
      ...message,
      [key]:
        `${interpolate(
          data.retryMessage ||
            (node.type === 'ask_date' ? dateRetryText(data, botToday()) : 'Invalid response, please try again.'),
          scope,
        )}\n${message[key]}`.slice(
          0,
          key === 'text' ? 4096 : 1024,
        ),
    };
  }
  if (data.retryMessage) return { type: 'text', text: interpolate(data.retryMessage, scope) };

  // Showing the buttons again is the most useful thing to say about buttons.
  if (node.type === 'ask_button' || node.type === 'ask_list') return questionMessage(node, scope);

  const hint = {
    email: 'Please reply with an email address.',
    number: 'Please reply with a number.',
    phone: 'Please reply with a phone number.',
  }[data.validation];
  if (node.type === 'ask_media') return { type: 'text', text: 'Please send a photo, video or file.' };
  if (node.type === 'ask_location')
    return { type: 'text', text: 'Please share your location using the button.' };
  return { type: 'text', text: hint ?? 'Sorry, I did not get that. Could you try again?' };
}

function questionExpiry(session, node) {
  const data = node.data ?? {};
  if (data.timeoutEnabled === false) return null;
  const minutes = data.timeoutEnabled ? Number(data.timeoutMinutes) : session.bot.completionWaitMinutes;
  return new Date(Date.now() + Math.max(1, Math.min(1440, minutes || 3)) * 60_000);
}

async function waitAgain(session, node, state, message) {
  const variables = { ...(session.variables ?? {}), __bot: state };
  await save(session, {
    variables,
    entries: [],
    waitingNodeId: node.id,
    expiresAt: questionExpiry(session, node),
  });
  try {
    await deliver(session, node, message);
  } catch (error) {
    await endSession(session, 'FAILED', error.message.slice(0, 500));
  }
}

async function invalidAnswer(session, node, currentState) {
  // Claim before incrementing: two simultaneous replies cannot consume two attempts.
  if (!(await claim(session, { waitingNodeId: node.id }, { waitingNodeId: null, expiresAt: null }))) return;
  const state = { ...(currentState ?? session.variables?.__bot ?? {}), nodeId: node.id };
  state.attempts = (state.attempts ?? 0) + 1;
  await appendLog(session.id, session.tenantId, [
    { kind: 'retry', nodeId: node.id, attempt: state.attempts },
  ]);
  if (state.attempts < Number(node.data.attempts ?? 3)) {
    await waitAgain(session, node, state, retryMessage(node, session));
    return;
  }
  const action = node.data.invalidAction ?? 'skip';
  if (action === 'drop') {
    try {
      await deliver(session, node, retryMessage(node, session));
    } finally {
      await endSession(session, 'STOPPED', 'Maximum invalid responses reached.');
    }
    return;
  }
  const fallbackHandle =
    node.type === 'ask_choice'
      ? node.data.allowOther
        ? 'other'
        : 'next'
      : ['ask_button', 'ask_list'].includes(node.type)
        ? 'fallback'
        : 'invalid';
  const handle = action === 'skip' ? 'next' : fallbackHandle;
  await walk(session, { from: node.id, handle, set: { __bot: null } });
}

function formQuestion(node, state, session) {
  const field = node.data.fields[state.formIndex];
  const scope = {
    ...(session.variables ?? {}),
    contact: { name: session.contactName ?? '', phone: session.contactId },
  };
  const body = `${state.formIndex + 1}/${node.data.fields.length}: ${interpolate(field.label, scope)}${field.type === 'date' ? ' (YYYY-MM-DD)' : ''}${field.required ? '' : '\nOptional: reply /skip to leave blank.'}`;
  if (field.type === 'select')
    return {
      type: 'list',
      body,
      buttonText: 'Choose an option',
      items: field.options.map((title, i) => ({ id: `form_option_${i}`, title })),
    };
  if (field.type === 'location') return { type: 'location_request', body };
  return { type: 'text', text: body, ...(field.type === 'media' ? { expectsMedia: true } : {}) };
}

async function resumeForm(session, node, message) {
  const state = { ...(session.variables?.__bot ?? { formIndex: -1, answers: {} }) };
  let answer;
  if (state.formIndex < 0) {
    const scope = session.variables ?? {};
    if (
      message.replyId !== 'form_start' &&
      norm(message.text) !== norm(interpolate(node.data.buttonText, scope))
    ) {
      await invalidAnswer(session, node, state);
      return;
    }
  } else {
    const field = node.data.fields[state.formIndex];
    if (!field) {
      await endSession(session, 'FAILED', 'This form changed during the session. Restart the form.');
      return;
    }
    answer = formAnswer(field, message);
    if (!answer.valid) {
      await invalidAnswer(session, node, state);
      return;
    }
  }
  if (!(await claim(session, { waitingNodeId: node.id }, { waitingNodeId: null, expiresAt: null }))) return;
  if (answer) state.answers = { ...state.answers, [node.data.fields[state.formIndex].key]: answer.value };
  state.formIndex += 1;
  state.attempts = 0;
  if (state.formIndex < node.data.fields.length) {
    await waitAgain(session, node, state, formQuestion(node, state, session));
    return;
  }
  await appendLog(session.id, session.tenantId, [
    { kind: 'form_completed', nodeId: node.id, fields: Object.keys(state.answers) },
  ]);
  await walk(session, {
    from: node.id,
    handle: 'next',
    set: { __bot: null, [node.data.variable]: state.answers, lastMessage: message.text ?? '' },
  });
}

async function expireQuestion(session) {
  const testing = session.channel === TEST_CHANNEL;
  const bot = testing ? { ...session.bot, publishedFlow: session.bot.draftFlow } : session.bot;
  if (!bot.publishedFlow || (!testing && (bot.status !== 'PUBLISHED' || bot.deletedAt))) {
    await endSession(session, 'STOPPED', 'The bot is no longer live.');
    return;
  }
  const nodeId = session.waitingNodeId;
  if (
    !nodeId ||
    !(await claim(
      session,
      { waitingNodeId: nodeId, expiresAt: { lte: new Date() } },
      { waitingNodeId: null, expiresAt: null },
    ))
  )
    return;
  if (bot.publishedFlow.edges.some((edge) => edge.source === nodeId && edge.sourceHandle === 'timeout')) {
    await appendLog(session.id, session.tenantId, [{ kind: 'timeout', nodeId }]);
    await walk({ ...session, bot }, { from: nodeId, handle: 'timeout', set: { __bot: null } });
  } else await endSession(session, 'EXPIRED', 'No response before the question timeout.');
}

// =============================================================================
//  Delivery and storage
// =============================================================================

/**
 * Send one message to the contact, and keep a copy where people will look for it.
 */
async function deliver(session, node, message) {
  if (
    (message.type === 'text' && !String(message.text ?? '').trim()) ||
    (['buttons', 'list', 'cta_url', 'location_request'].includes(message.type) &&
      !String(message.body ?? '').trim())
  )
    throw new Error('The message is empty after filling its variables.');
  const type = {
    text: 'send_text',
    media: 'send_media',
    cta_url: 'send_cta_url',
    location: 'send_location',
    buttons: 'ask_button',
    list: 'ask_list',
  }[message.type];
  if (type) {
    const errors = checkAdvancedNode(type, message);
    if (errors.length) throw new Error(`Cannot send this message: ${errors[0]}`);
  }
  let sent = null;
  if (session.channel === 'WHATSAPP') {
    const integration = await prisma.integration.findFirst({
      where: { id: session.integrationId, tenantId: session.tenantId, deletedAt: null },
    });
    if (!integration) throw new Error('The WhatsApp channel this bot runs on was disconnected.');
    sent = await withCredentials(integration, async (credentials) => {
      let payload = message;
      if (message.type === 'media' && message.mediaKey) {
        if (
          !ownedMediaKey(session.tenantId, message.mediaKey) ||
          MEDIA_TYPES[message.mimeType]?.kind !== message.mediaType
        )
          throw new Error('This media is not available in the workspace.');
        const bytes = await storage().get(message.mediaKey);
        const mediaId = await uploadBotMedia({
          credentials,
          bytes,
          mimeType: message.mimeType,
          filename: message.filename,
        });
        payload = { ...message, mediaId };
      }
      return sendMessage({ credentials, to: session.contactId, message: payload });
    });
  }
  if (session.channel === 'TELEGRAM') {
    const integration = await prisma.integration.findFirst({
      where: { id: session.integrationId, tenantId: session.tenantId, deletedAt: null },
    });
    if (!integration) throw new Error('The Telegram bot this flow runs on was disconnected.');
    if (
      message.type === 'media' &&
      message.mediaKey &&
      (!ownedMediaKey(session.tenantId, message.mediaKey) || MEDIA_TYPES[message.mimeType]?.kind !== message.mediaType)
    ) {
      throw new Error('This media is not available in the workspace.');
    }
    // Imported here, not at the top: the Telegram channel imports this file.
    const { sendBotMessage } = await import('./telegram-channel.service.js');
    sent = await sendBotMessage(integration, session.contactId, message);
  }
  // WEB_WIDGET: the widget reads the conversation; the stored copy below is the delivery.
  // PLAYGROUND: the log entry below is the delivery.

  await appendLog(session.id, session.tenantId, [{ kind: 'out', nodeId: node.id, message }]);

  if (session.conversationId) {
    await recordMessage({
      tenantId: session.tenantId,
      conversationId: session.conversationId,
      role: 'ASSISTANT',
      content: asText(message),
      meta: {
        source: 'bot',
        botId: session.botId,
        sessionId: session.id,
        nodeId: node.id,
        payload: message,
        // What delivery receipts are matched on — the ticks in the inbox.
        ...(sent?.messageId ? { whatsappMessageId: sent.messageId, deliveryStatus: 'sent' } : {}),
      },
    });
  }
}

/** A bot message as plain text, for transcripts, search and channels with no buttons. */
export function asText(message) {
  switch (message.type) {
    case 'text':
      return message.text;
    case 'media':
      return [
        message.caption,
        `[${message.mediaType}] ${message.filename || message.url || 'Uploaded attachment'}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'template':
      return `[template] ${message.template}`;
    case 'location':
      return [message.name, message.address, `[location] ${message.latitude}, ${message.longitude}`]
        .filter(Boolean)
        .join('\n');
    case 'buttons':
      return [
        message.header,
        message.body,
        message.buttons.map((button) => `[${button.title}]`).join(' '),
        message.footer,
      ]
        .filter(Boolean)
        .join('\n');
    case 'list':
      return [message.body, ...message.items.map((item, index) => `${index + 1}. ${item.title}`)]
        .filter(Boolean)
        .join('\n');
    case 'cta_url':
      return [message.body, `${message.buttonText}: ${message.url}`].filter(Boolean).join('\n');
    case 'location_request':
      return `${message.body}\n[Share location]`;
    default:
      return '';
  }
}

async function save(session, { variables, entries, status, error, ...position }) {
  const ended = status && status !== 'ACTIVE';
  await runAsSystem('save a bot session', async () => {
    const current = await prisma.botSession.findFirst({
      where: { id: session.id, tenantId: session.tenantId },
      select: { log: true, status: true },
    });
    // Ended elsewhere in the meantime (unpublished, a person took over): keep that.
    if (!current || current.status !== 'ACTIVE') return;

    await prisma.botSession.update({
      where: { id: session.id },
      data: {
        variables: trimVariables(variables),
        log: capLog([...(current.log ?? []), ...stamp(entries)]),
        ...position,
        ...(ended
          ? {
              status,
              endedAt: new Date(),
              waitingNodeId: null,
              delayNodeId: null,
              resumeAt: null,
              expiresAt: null,
            }
          : {}),
        ...(error ? { error } : {}),
      },
    });
  });
}

async function appendLog(sessionId, tenantId, entries) {
  await runAsSystem('append to a bot log', async () => {
    const current = await prisma.botSession.findFirst({
      where: { id: sessionId, tenantId },
      select: { log: true },
    });
    if (!current) return;
    await prisma.botSession.update({
      where: { id: sessionId },
      data: { log: capLog([...(current.log ?? []), ...stamp(entries)]) },
    });
  });
}

async function endSession(session, status, reason) {
  await runAsSystem('end a bot session', () =>
    prisma.botSession.updateMany({
      where: { id: session.id, tenantId: session.tenantId, status: 'ACTIVE' },
      data: {
        status,
        endedAt: new Date(),
        error: reason,
        waitingNodeId: null,
        delayNodeId: null,
        resumeAt: null,
      },
    }),
  );
}

/** An active session that should not continue: its bot went offline, or its question timed out. */
async function dropIfStale(session) {
  if (!session) return null;

  if (session.bot.deletedAt || session.bot.status !== 'PUBLISHED' || !session.bot.publishedFlow) {
    await endSession(session, 'STOPPED', 'The bot is no longer live.');
    return null;
  }
  if (session.waitingNodeId && session.expiresAt && session.expiresAt < new Date()) {
    await expireQuestion(session);
    return prisma.botSession.findFirst({
      where: { id: session.id, tenantId: session.tenantId, status: 'ACTIVE' },
      include: { bot: true },
    });
  }
  return session;
}

/** The conversation id for this contact, opened if needed (see conversation-store.js). */
async function ensureConversation(params) {
  const conversation = await openConversationFor(params);
  return conversation?.id ?? null;
}

async function recordInbound(tenantId, conversationId, message) {
  if (!conversationId) return;
  await recordMessage({
    tenantId,
    conversationId,
    role: 'USER',
    content: describeInbound(message),
    meta: inboundMeta(message, 'bot'),
  });
}

/** What the inbox needs to show an inbound message: its WhatsApp id, kind, tap, media or place. */
export function inboundMeta(message, source) {
  return {
    source,
    ...(message.externalId ? { whatsappMessageId: message.externalId } : {}),
    ...(message.type ? { whatsappType: message.type } : {}),
    ...(message.replyId ? { replyId: message.replyId } : {}),
    ...(message.media ? { media: message.media } : {}),
    ...(message.location ? { location: message.location } : {}),
  };
}

export function describeInbound(message) {
  if (message.text) return message.text;
  if (message.location) return `[location] ${message.location.latitude}, ${message.location.longitude}`;
  if (message.media) return `[${message.media.kind}]`;
  return `[${message.type ?? 'message'}]`;
}

function scheduleWake(tenantId, sessionId, resumeAt) {
  const delay = resumeAt.getTime() - Date.now();
  if (delay > IN_PROCESS_DELAY_MS) return; // the per-minute job has it

  const timer = setTimeout(
    () => {
      void runWithContext({ tenantId, actorType: 'SYSTEM', requestId: `bot-delay:${sessionId}` }, () =>
        wakeDelay(tenantId, sessionId),
      ).catch((error) => log.error({ err: error, sessionId }, 'Failed to wake a bot delay'));
    },
    Math.max(0, delay),
  );
  timer.unref?.();
}

function stamp(entries) {
  const at = new Date().toISOString();
  return entries.map((entry) => ({ at, ...entry }));
}

function capLog(entries) {
  return entries.length > LIMITS.logEntries ? entries.slice(-LIMITS.logEntries) : entries;
}

function trimVariables(variables) {
  const entries = Object.entries(variables)
    .filter(([key]) => key !== '__bot')
    .slice(0, LIMITS.variables);
  if (variables.__bot) entries.push(['__bot', variables.__bot]);
  return Object.fromEntries(entries);
}
