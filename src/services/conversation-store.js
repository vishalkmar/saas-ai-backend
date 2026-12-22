import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

/**
 * Writing messages onto a conversation outside the agent (Phases 38–39).
 *
 * The bot runtime, the inbox (a teammate's reply, a message held while a
 * teammate has taken over) and the WhatsApp channel all store messages that
 * never went through `ask()`. They all go through here, so each one keeps the
 * conversation's inbox fields true: when it last moved, what it last said,
 * and how many messages from the contact nobody has read yet.
 */

const PREVIEW_LENGTH = 200;

/** The update every new message makes to its conversation. */
export function activity(content, { inbound }) {
  return {
    messageCount: { increment: 1 },
    lastMessageAt: new Date(),
    lastMessagePreview: String(content ?? '').slice(0, PREVIEW_LENGTH),
    ...(inbound ? { unreadCount: { increment: 1 } } : {}),
  };
}

/**
 * Store one message.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.conversationId
 * @param {'USER'|'ASSISTANT'|'SYSTEM'} params.role
 * @param {string} params.content
 * @param {object} [params.meta]
 * @returns {Promise<object>} the message row
 */
export async function recordMessage({ tenantId, conversationId, role, content, meta }) {
  const inbound = role === 'USER';
  const [message] = await runAsSystem('record a conversation message', () =>
    prisma.$transaction([
      prisma.message.create({ data: { tenantId, conversationId, role, content, meta: meta ?? undefined } }),
      prisma.conversation.update({
        where: { id: conversationId },
        data: {
          ...activity(content, { inbound }),
          // A resolved conversation that hears from the contact again is open again.
          ...(inbound ? { status: 'OPEN', endedAt: null } : {}),
        },
      }),
    ]),
  );
  return message;
}

/**
 * The conversation this contact's messages belong to on this channel — the
 * same one the AI agent uses, keyed the same way, so the inbox shows one
 * thread per contact.
 *
 * @returns {Promise<object|null>} the row, or null when the workspace has no agent to own it
 */
export async function ensureConversation({ tenantId, agentId, channel, contact }) {
  const existing = await prisma.conversation.findFirst({ where: { tenantId, channel, externalId: contact.id } });
  if (existing) return existing;

  const owner =
    agentId ??
    (
      await prisma.agent.findFirst({
        where: { tenantId, deletedAt: null, purpose: 'CHAT' },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
        select: { id: true },
      })
    )?.id;
  if (!owner) return null;

  return runAsSystem('open a conversation', () =>
    prisma.conversation.create({
      data: {
        tenantId,
        agentId: owner,
        channel,
        externalId: contact.id,
        endUserIdentifier: contact.id,
        endUserName: contact.name ?? null,
        endUserMeta: { channel: channel.toLowerCase() },
      },
    }),
  );
}

/** Reopen a resolved conversation the contact has written to again. */
export async function reopenIfResolved(conversation) {
  if (conversation?.status !== 'CLOSED') return;
  await runAsSystem('reopen a conversation', () =>
    prisma.conversation.update({ where: { id: conversation.id }, data: { status: 'OPEN', endedAt: null } }),
  );
}
