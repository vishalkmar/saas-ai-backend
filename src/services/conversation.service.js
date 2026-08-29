import { NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { answerQuestion } from './agent-graph.service.js';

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
  persist = true,
  signal,
}) {
  const conversation = persist
    ? await openConversation({ tenantId, agentId, conversationId, channel, externalId, endUser, apiKeyId })
    : null;

  const history = conversation ? await loadHistory(tenantId, conversation.id) : [];

  const result = await answerQuestion({ tenantId, agentId, question, history, signal });

  if (!conversation) return { ...result, conversationId: null };

  await recordTurn({ tenantId, conversation, question, result });

  return { ...result, conversationId: conversation.id };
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
  await runAsSystem('record a conversation turn', () =>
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
        data: { messageCount: { increment: 2 } },
      }),
    ]),
  );

  log.debug(
    { conversationId: conversation.id, answered: result.answered, reason: result.reason },
    'Recorded a turn',
  );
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
