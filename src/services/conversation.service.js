import { channelName, featureForChannel } from '../config/meters.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { meteredIterator, withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { answerQuestion, answerQuestionStream } from './agent-graph.service.js';
import { assertMessageAllowance } from './usage.service.js';

/**
 * Channels whose answers are metered as messages, and so are stopped when a
 * plan's message allowance runs out (Phase 29). Voice is metered in minutes,
 * and the playground is the customer testing their own agent.
 */
const MESSAGE_METERED = new Set(['WEB_WIDGET', 'WHATSAPP', 'EMAIL', 'API']);

/** Channels where a new message from the contact reopens a resolved conversation (Phase 39). */
const REOPENING_CHANNELS = new Set(['WHATSAPP', 'EMAIL']);

const log = createLogger('conversation');

/**
 * A conversation, and the memory that makes it one (module 18.06).
 *
 * ## Short-term memory is a window, not a summary
 *
 * The last few turns are replayed verbatim. No running summary, no vector
 * memory over past conversations — both are ways of introducing invented
 * content into a system whose whole promise is that it only says what the
 * customer's documents say.
 *
 * A summary is a model's paraphrase of what was said, and once it is in the
 * context the agent can quote it as if it were sourced. A window cannot do
 * that: everything in it is something that was genuinely said.
 *
 * ## Why the window is small
 *
 * Six turns. Long enough to resolve "how long does that take?", short enough
 * that a conversation from an hour ago is not steering an answer now — and
 * every turn costs input tokens on every subsequent question, on every
 * conversation, forever.
 */

/**
 * Whose usage a model call inside `ask` is (Phase 48.1): the agent, the
 * feature its channel belongs to, the API key when there is one, and the
 * conversation as the resource.
 */
function meteringFor({ agentId, channel, apiKeyId, conversation }) {
  return {
    agentId,
    feature: featureForChannel(channel),
    channel: channelName(channel),
    ...(apiKeyId ? { actorType: 'API_KEY', actorId: apiKeyId } : {}),
    ...(conversation ? { resourceType: 'conversation', resourceId: conversation.id } : {}),
  };
}

/** Turns replayed into the model. Three exchanges. */
const MEMORY_TURNS = 6;

/**
 * Ask an agent a question inside a conversation.
 *
 * Creates the conversation on first use, records both messages, and returns the
 * answer with everything needed to show it.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.question
 * @param {string} [params.conversationId]  continues an existing one
 * @param {string} [params.channel]
 * @param {string} [params.externalId]      the caller's own id for this thread
 * @param {object} [params.endUser]         { identifier, name, meta }
 * @param {string} [params.apiKeyId]
 * @param {object} [params.config]          a persona override — the playground's draft mode
 * @param {boolean} [params.persist]        false for the playground's dry runs
 * @param {AbortSignal} [params.signal]
 */
export async function ask({
  tenantId,
  agentId,
  question,
  conversationId,
  channel = 'WEB_WIDGET',
  externalId,
  endUser,
  apiKeyId,
  config,
  persist = true,
  signal,
}) {
  // Before anything is written: a refused question must not open a conversation.
  if (MESSAGE_METERED.has(channel)) await assertMessageAllowance(tenantId);

  const conversation = persist
    ? await openConversation({ tenantId, agentId, conversationId, channel, externalId, endUser, apiKeyId })
    : null;

  const history = conversation ? await loadHistory(tenantId, conversation.id) : [];

  const result = await withMetering(meteringFor({ agentId, channel, apiKeyId, conversation }), () =>
    answerQuestion({ tenantId, agentId, question, history, config, signal }),
  );

  if (!conversation) return { ...result, conversationId: null, messageId: null };

  const { assistantMessageId } = await recordTurn({ tenantId, conversation, question, result });

  return { ...result, conversationId: conversation.id, messageId: assistantMessageId };
}

/**
 * Find or create the conversation this question belongs to.
 *
 * `externalId` is how a channel says "this is the same thread" — a WhatsApp
 * number, a widget session, an email thread id. It is unique per tenant and
 * channel, so the same customer on two channels is two conversations, which is
 * right: they are two threads with two histories.
 */
async function openConversation({ tenantId, agentId, conversationId, channel, externalId, endUser, apiKeyId }) {
  /*
   * The agent is checked here, before anything is written.
   *
   * The graph checks it too, but it does so *after* this function has already
   * created a row — so asking with another workspace's agent id left a
   * conversation attached to an agent the asker does not own, and only then
   * failed. Nothing was leaked by it, but the row is a lie about who talked to
   * whom, and it is the kind that quietly reaches a report.
   */
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  if (conversationId) {
    const existing = await prisma.conversation.findFirst({
      where: { id: conversationId, tenantId, agentId },
    });
    if (!existing) throw new NotFoundError('Conversation');
    return existing;
  }

  if (externalId) {
    const existing = await prisma.conversation.findFirst({
      where: { tenantId, channel, externalId },
    });
    if (existing) return existing;
  }

  return runAsSystem('open a conversation', () =>
    prisma.conversation.create({
      data: {
        tenantId,
        agentId,
        channel,
        externalId: externalId ?? null,
        apiKeyId: apiKeyId ?? null,
        endUserIdentifier: endUser?.identifier ?? null,
        endUserName: endUser?.name ?? null,
        endUserMeta: endUser?.meta ?? undefined,
      },
    }),
  );
}

/**
 * The recent turns, oldest first.
 *
 * Ordered `desc` then reversed rather than `asc` with an offset: the *latest*
 * turns are what memory means, and a conversation of four hundred messages
 * should not be counted to find its end.
 */
export async function loadHistory(tenantId, conversationId, limit = MEMORY_TURNS) {
  const messages = await prisma.message.findMany({
    where: { tenantId, conversationId },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: { role: true, content: true },
  });

  return messages.reverse();
}

/**
 * Write both halves of the exchange.
 *
 * In one transaction with the conversation's counter, so a crash between them
 * cannot leave a conversation whose `messageCount` disagrees with the messages
 * it has — a number that is wrong is worse than one that is absent, because it
 * is believed.
 */
async function recordTurn({ tenantId, conversation, question, result }) {
  const [, assistant] = await runAsSystem('record a conversation turn', () =>
    prisma.$transaction([
      prisma.message.create({
        data: { tenantId, conversationId: conversation.id, role: 'USER', content: question },
      }),
      prisma.message.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          role: 'ASSISTANT',
          content: result.answer,
          model: result.usage.model,
          tokensIn: result.usage.tokensIn,
          tokensOut: result.usage.tokensOut,
          latencyMs: result.latencyMs,
          /*
           * Citations are stored on the message, not recomputed later. The
           * passages a document produced change when it is re-ingested, so a
           * citation resolved months from now would point at whatever the
           * document says *then* — and an answer must be traceable to what it
           * was actually grounded in.
           */
          citations: result.citations.length > 0 ? result.citations : undefined,
          meta: { answered: result.answered, reason: result.reason },
        },
      }),
      prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          messageCount: { increment: 2 },
          // Phase 39 — what the inbox lists and counts on. One unread: the question.
          lastMessageAt: new Date(),
          lastMessagePreview: String(result.answer ?? '').slice(0, 200),
          unreadCount: { increment: 1 },
          // A contact writing again on a messaging channel reopens a resolved thread.
          // API and widget conversations keep their own close semantics.
          ...(conversation.status === 'CLOSED' && REOPENING_CHANNELS.has(conversation.channel)
            ? { status: 'OPEN', endedAt: null }
            : {}),
        },
      }),
    ]),
  );

  log.debug(
    { conversationId: conversation.id, answered: result.answered, reason: result.reason },
    'Recorded a turn',
  );

  return { assistantMessageId: assistant.id };
}

/**
 * A conversation with its messages, for the transcript view.
 *
 * @param {string} tenantId
 * @param {string} conversationId
 */
export async function getConversation(tenantId, conversationId) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    include: {
      messages: { orderBy: { createdAt: 'asc' } },
      agent: { select: { id: true, name: true } },
    },
  });

  if (!conversation) throw new NotFoundError('Conversation');
  return conversation;
}

/**
 * Ask a question and stream the answer back (modules 20.01–20.03).
 *
 * The same opening and the same recording as `ask` — the only difference is
 * that the answer arrives in pieces. Deliberately built on the shared
 * `answerQuestionStream`, whose final event carries exactly what
 * `answerQuestion` returns, so `recordTurn` does not know or care which path
 * produced the turn it is writing.
 *
 * ## The turn is recorded when the stream finishes, not as it goes
 *
 * A half-written assistant message would come back as history on the next
 * question and be replayed to the model as something the agent had said. If the
 * stream dies, the exchange is recorded as the failure it was rather than as a
 * truncated answer that reads like a complete one.
 *
 * @param {object} params  as `ask`
 * @returns {AsyncGenerator<object>}
 */
export async function* askStream({
  tenantId,
  agentId,
  question,
  conversationId,
  channel = 'WEB_WIDGET',
  externalId,
  endUser,
  apiKeyId,
  config,
  persist = true,
  signal,
}) {
  if (MESSAGE_METERED.has(channel)) await assertMessageAllowance(tenantId);

  const conversation = persist
    ? await openConversation({ tenantId, agentId, conversationId, channel, externalId, endUser, apiKeyId })
    : null;

  const history = conversation ? await loadHistory(tenantId, conversation.id) : [];

  if (conversation) {
    // Sent first so a client can show the thread and enable feedback controls
    // before a single token of the answer has arrived.
    yield { type: 'conversation', conversationId: conversation.id };
  }

  let result = null;

  try {
    for await (const event of meteredIterator(
      meteringFor({ agentId, channel, apiKeyId, conversation }),
      answerQuestionStream({ tenantId, agentId, question, history, config, signal }),
    )) {
      if (event.type === 'done') result = event.result;
      yield event;
    }
  } finally {
    /*
     * `finally`, so a client that closes the tab mid-answer still leaves a
     * recorded exchange. What was generated up to that point is a real thing the
     * agent produced, and losing it would make the transcript lie about what
     * happened.
     */
    if (conversation && result) {
      const turn = await recordTurn({ tenantId, conversation, question, result });
      yield { type: 'saved', messageId: turn.assistantMessageId };
    }
  }
}

/**
 * A reader's verdict on one answer (module 20.07).
 *
 * Feedback is stored on the **message**, not on the conversation, because it is
 * one answer that was good or bad — a conversation-level score cannot tell
 * anybody which reply to look at. `null` clears it, so a mis-click is
 * recoverable.
 *
 * @param {string} tenantId
 * @param {string} messageId
 * @param {'POSITIVE'|'NEGATIVE'|null} feedback
 * @param {string} [comment]
 */
export async function rateMessage(tenantId, messageId, feedback, comment) {
  const message = await prisma.message.findFirst({
    where: { id: messageId, tenantId },
    select: { id: true, role: true, meta: true },
  });

  if (!message) throw new NotFoundError('Message');

  /*
   * Only the agent's own replies can be rated. Rating the question would be
   * somebody rating themselves, and it would quietly pollute the answer-quality
   * numbers Phase 29 reports.
   */
  if (message.role !== 'ASSISTANT') {
    throw new ValidationError(
      [{ field: 'messageId', message: 'Only the agent’s replies can be rated.' }],
      'That message cannot be rated.',
    );
  }

  const updated = await runAsSystem('rate a message', () =>
    prisma.message.update({
      where: { id: message.id },
      data: {
        feedback,
        meta: {
          ...(message.meta ?? {}),
          // Kept beside the rating: a thumbs-down with a reason is worth ten
          // without one, and it is the only place the reader says why.
          feedbackComment: comment?.trim() || undefined,
          feedbackAt: feedback ? new Date().toISOString() : undefined,
        },
      },
      select: { id: true, feedback: true, meta: true },
    }),
  );

  log.info({ messageId, feedback }, 'Recorded feedback on an answer');
  return updated;
}

/**
 * A rating for the conversation as a whole (module 20.07).
 *
 * Separate from message feedback and asked at a different moment: "was that
 * reply useful" is about one answer, "did we sort you out" is about the visit.
 * Both are worth having and neither substitutes for the other.
 *
 * @param {string} tenantId
 * @param {string} conversationId
 * @param {{ rating: number, comment?: string }} input
 */
export async function rateConversation(tenantId, conversationId, { rating, comment }) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: { id: true },
  });

  if (!conversation) throw new NotFoundError('Conversation');

  return runAsSystem('rate a conversation', () =>
    prisma.conversation.update({
      where: { id: conversation.id },
      data: { rating, ratingComment: comment?.trim() || null },
      select: { id: true, rating: true, ratingComment: true },
    }),
  );
}

/**
 * Close a conversation (module 20.02).
 *
 * `endedAt` is what makes a call duration or a session length computable later,
 * and a conversation nobody ever closes is one that shows as open forever in
 * every report.
 */
export async function closeConversation(tenantId, conversationId) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: { id: true, startedAt: true, endedAt: true },
  });

  if (!conversation) throw new NotFoundError('Conversation');
  if (conversation.endedAt) return conversation;

  const endedAt = new Date();

  return runAsSystem('close a conversation', () =>
    prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        status: 'CLOSED',
        endedAt,
        callDurationSeconds: Math.round((endedAt - conversation.startedAt) / 1000),
      },
      select: { id: true, status: true, endedAt: true, callDurationSeconds: true },
    }),
  );
}

/**
 * @param {string} tenantId
 * @param {{ agentId?: string, limit?: number }} [filters]
 */
export async function listConversations(tenantId, { agentId, limit = 50 } = {}) {
  return prisma.conversation.findMany({
    where: { tenantId, ...(agentId ? { agentId } : {}) },
    orderBy: { startedAt: 'desc' },
    take: limit,
    include: {
      agent: { select: { id: true, name: true } },
      // The last message is what a list row shows; loading them all to find it
      // would read an entire transcript per row.
      messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { content: true, role: true } },
    },
  });
}
