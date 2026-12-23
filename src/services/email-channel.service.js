import { ConflictError, NotFoundError } from '../lib/errors.js';
import {
  mayReplyTo,
  replySubject,
  stripQuotedReply,
  threadKeyOf,
  withinReplyLimits,
} from '../lib/email-loop-guard.js';
import { createLogger } from '../lib/logger.js';
import { checkMailbox, fetchUnread, sendReply } from '../lib/mailbox.js';
import { prisma } from '../lib/prisma.js';
import { runWithContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { ask } from './conversation.service.js';
import { registerIntegrationCheck, withCredentials } from './integration.service.js';
import { recordUsage } from './usage.service.js';

const log = createLogger('email-channel');

/**
 * Email as a way in to the agent (modules 23.01–23.05).
 *
 * ## The channel is thin; the guard is not
 *
 * An email is a question. `ask()` answers it with the same retrieval, persona
 * and guardrails as every other channel. What is *not* thin is the decision
 * about whether to answer at all — two auto-responders that reply to each other
 * send tens of thousands of messages overnight and get a customer's domain
 * blocklisted. That decision lives in `email-loop-guard.js`, pure and tested
 * exhaustively, and every message goes through it.
 *
 * ## Nothing is sent until the reply is written
 *
 * A message is claimed, answered, and only then sent. If the agent fails, the
 * message is recorded as unanswered and the mailbox is not touched — a
 * half-written reply going out is worse than none.
 *
 * ## Drafts are the default worth having
 *
 * `autoSend` is off unless a customer turns it on. An agent answering support
 * email in a company's own voice, unsupervised, from day one is a decision they
 * should make deliberately after reading a few drafts — not one they discover
 * they made.
 */

/** How long the rate window is. See `withinReplyLimits`. */
const RATE_WINDOW_MS = 60 * 60 * 1000;

registerIntegrationCheck('EMAIL', checkMailbox);

/**
 * Poll a mailbox and answer what is in it (module 23.01).
 *
 * @param {object} integration  a raw Integration row
 * @param {{ limit?: number }} [options]
 */
export async function pollMailbox(integration, { limit = 25 } = {}) {
  const settings = integration.config ?? {};
  const summary = { fetched: 0, answered: 0, drafted: 0, skipped: 0, failed: 0 };

  const messages = await withCredentials(integration, (credentials) =>
    fetchUnread(credentials, { limit, mailbox: settings.mailbox ?? 'INBOX' }),
  );

  summary.fetched = messages.length;
  if (messages.length === 0) return summary;

  const ourAddress = await withCredentials(integration, async (c) => c.fromAddress);

  for (const message of messages) {
    /*
     * Answered inside a tenant context.
     *
     * A poll runs from the scheduler, where nothing has authenticated, and every
     * tenant-scoped query inside `ask()` is denied by default. `END_USER`
     * because that is who wrote: a member of the public with no account here.
     */
    const context = {
      tenantId: integration.tenantId,
      actorType: 'END_USER',
      requestId: `mail:${message.messageId ?? message.uid}`,
    };

    try {
      const outcome = await runWithContext(context, () =>
        handleMessage({ integration, message, ourAddress, settings }),
      );

      summary[outcome] = (summary[outcome] ?? 0) + 1;
    } catch (error) {
      summary.failed += 1;
      log.error(
        { err: error, tenantId: integration.tenantId, messageId: message.messageId },
        'Failed to handle an email',
      );
    }
  }

  log.info({ tenantId: integration.tenantId, ...summary }, 'Polled a mailbox');
  return summary;
}

/**
 * One message.
 *
 * @returns {Promise<'answered'|'drafted'|'skipped'>}
 */
async function handleMessage({ integration, message, ourAddress, settings }) {
  const sender = message.from?.address ?? null;

  // --- 1. may we answer this at all? ---------------------------------------

  const verdict = mayReplyTo({
    headers: message.headers,
    from: sender,
    ourAddress,
    subject: message.subject,
  });

  if (!verdict.allowed) {
    recordSkip(integration, message, verdict);
    log.info({ reason: verdict.reason, from: sender }, 'Did not reply to an email');
    return 'skipped';
  }

  // --- 2. have we already? -------------------------------------------------

  if (message.messageId && !(await claimMessage(integration.tenantId, message.messageId))) {
    // The same message read twice — a mailbox restored from backup, or a poll
    // that overlapped with the previous one.
    return 'skipped';
  }

  // --- 3. how much have we sent lately? ------------------------------------

  const rate = await replyCounts(integration, sender);
  const limits = withinReplyLimits({
    ...rate,
    perSenderLimit: settings.perSenderLimit ?? 5,
    perMailboxLimit: settings.perMailboxLimit ?? 100,
  });

  if (!limits.allowed) {
    recordSkip(integration, message, limits);
    log.warn({ reason: limits.reason, from: sender, ...rate }, 'Reply limit reached');
    return 'skipped';
  }

  // --- 4. ask -------------------------------------------------------------

  /*
   * The quoted history is cut off first. A reply carries the whole previous
   * conversation underneath it, and sending that to the agent buries the actual
   * question in a thousand tokens of what the agent itself said last time —
   * retrieval then matches the quote rather than the new sentence.
   */
  const question = stripQuotedReply(message.text);

  if (!question.trim()) {
    recordSkip(integration, message, {
      reason: 'empty',
      detail: 'The message had no readable text.',
    });
    return 'skipped';
  }

  const result = await ask({
    tenantId: integration.tenantId,
    agentId: integration.agentId,
    question: subjectPrefixed(message.subject, question),
    channel: 'EMAIL',
    // The thread's root message id: stable for the life of the thread, unlike
    // `In-Reply-To`, which changes with every reply and would split one thread
    // into many conversations.
    externalId: threadKeyOf(message),
    endUser: {
      identifier: sender,
      name: message.from?.name ?? null,
      meta: { channel: 'email', subject: message.subject },
    },
  });

  await tagInbound(integration.tenantId, result.conversationId, message);

  await recordUsage({
    tenantId: integration.tenantId,
    agentId: integration.agentId,
    conversationId: result.conversationId,
    metric: 'MESSAGES',
    quantity: 1,
    unit: 'messages',
    channel: 'email',
    actorType: 'END_USER',
    resourceType: 'conversation',
    resourceId: result.conversationId,
    idempotencyKey: result.messageId ? `message:${result.messageId}` : undefined,
    meta: { channel: 'email', answered: result.answered, reason: result.reason },
  });

  // --- 5. send it, or leave it for a person (module 23.03) -----------------

  /*
   * Kept with the draft, not recomputed when somebody approves it: by then the
   * original message may have been read and re-read, and a reply that has lost
   * its `References` arrives as a disconnected email the recipient has to go
   * and match up by hand.
   */
  const threading = {
    to: sender,
    subject: message.subject,
    inReplyTo: message.messageId ?? null,
    references: [...(message.references ?? []), message.messageId].filter(Boolean),
  };

  if (!settings.autoSend) {
    await markDraft(integration.tenantId, result.messageId, threading);
    log.info({ conversationId: result.conversationId }, 'Drafted an email reply for review');
    return 'drafted';
  }

  /*
   * An answer the agent could not give is not sent.
   *
   * On a chat channel a fallback is a reply; in an inbox it is an email saying
   * "I do not know", which is worse than the enquiry sitting there for a person
   * to pick up. It is drafted instead, so somebody sees it.
   */
  if (!result.answered) {
    await markDraft(integration.tenantId, result.messageId, { ...threading, reason: result.reason });
    log.info({ reason: result.reason }, 'Agent could not answer an email; left it as a draft');
    return 'drafted';
  }

  await withCredentials(integration, (credentials) =>
    sendReply(credentials, {
      to: sender,
      subject: replySubject(message.subject),
      text: result.answer,
      inReplyTo: message.messageId ?? undefined,
      // The full ancestry plus this message, which is what threads the reply
      // into the conversation in the recipient's client.
      references: [...(message.references ?? []), message.messageId].filter(Boolean),
    }),
  );

  await markSent(integration.tenantId, result.messageId);
  return 'answered';
}

/**
 * Send a draft that a person has approved (module 23.03).
 *
 * @param {string} tenantId
 * @param {string} messageId  the agent's own stored reply
 * @param {{ text?: string, actor?: object }} [options]
 */
export async function sendDraft(tenantId, messageId, { text, actor } = {}) {
  const message = await prisma.message.findFirst({
    where: { id: messageId, tenantId, role: 'ASSISTANT' },
    include: { conversation: true },
  });

  if (!message) throw new NotFoundError('Draft');

  const draft = message.meta?.emailDraft;
  if (!draft) throw new ConflictError('That reply is not an email draft.');
  if (message.meta?.emailSentAt) throw new ConflictError('That reply has already been sent.');

  const integration = await requireConnected(tenantId);

  const sent = await withCredentials(integration, (credentials) =>
    sendReply(credentials, {
      to: draft.to,
      subject: replySubject(draft.subject),
      // An edited reply replaces the agent's, which is the point of review.
      text: text?.trim() || message.content,
      inReplyTo: draft.inReplyTo ?? undefined,
      references: draft.references ?? [],
    }),
  );

  await runAsSystem('mark an email draft sent', () =>
    prisma.message.update({
      where: { id: message.id },
      data: {
        ...(text?.trim() ? { content: text.trim() } : {}),
        meta: {
          ...(message.meta ?? {}),
          emailSentAt: new Date().toISOString(),
          emailEditedBy: text?.trim() ? (actor?.userId ?? null) : null,
        },
      },
    }),
  );

  log.info({ tenantId, messageId, to: draft.to }, 'Sent a reviewed email draft');
  return { sent: true, to: draft.to, providerMessageId: sent.messageId };
}

/** Replies waiting for somebody to look at them (module 23.03). */
export async function listDrafts(tenantId, { limit = 50 } = {}) {
  const messages = await prisma.message.findMany({
    where: {
      tenantId,
      role: 'ASSISTANT',
      conversation: { channel: 'EMAIL' },
      meta: { path: ['emailDraft'], not: 'null' },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: {
      conversation: { select: { id: true, externalId: true, endUserIdentifier: true } },
    },
  });

  return messages
    .filter((message) => !message.meta?.emailSentAt)
    .map((message) => ({
      id: message.id,
      conversationId: message.conversationId,
      to: message.meta?.emailDraft?.to ?? null,
      subject: message.meta?.emailDraft?.subject ?? null,
      /** Why the agent could not answer, when that is why it is a draft. */
      reason: message.meta?.emailDraft?.reason ?? null,
      body: message.content,
      citations: message.citations ?? [],
      createdAt: message.createdAt,
    }));
}

/** Whether this workspace's mailbox is working. */
export async function emailStatus(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'EMAIL', deletedAt: null },
    include: { agent: { select: { id: true, name: true } } },
  });

  if (!integration) return { connected: false, reason: 'No mailbox is connected.' };

  const pending = await prisma.message.count({
    where: {
      tenantId,
      role: 'ASSISTANT',
      conversation: { channel: 'EMAIL' },
      meta: { path: ['emailDraft'], not: 'null' },
    },
  });

  return {
    connected: integration.status === 'CONNECTED',
    status: integration.status,
    agent: integration.agent,
    autoSend: Boolean(integration.config?.autoSend),
    lastError: integration.lastError,
    lastCheckedAt: integration.lastCheckedAt,
    pendingDrafts: pending,
    ...(integration.config ?? {}),
  };
}

/**
 * Poll every connected mailbox. The scheduled job calls this.
 *
 * Deliberately sequential: mailboxes are polled every few minutes and a burst
 * of concurrent IMAP connections from one IP is what gets a server to start
 * rate-limiting, or blocking, an address that was working fine.
 */
export async function pollAllMailboxes({ limit = 25 } = {}) {
  const integrations = await runAsSystem('find connected mailboxes', () =>
    prisma.integration.findMany({
      where: { type: 'EMAIL', status: 'CONNECTED', deletedAt: null },
    }),
  );

  const results = [];

  for (const integration of integrations) {
    try {
      results.push({ tenantId: integration.tenantId, ...(await pollMailbox(integration, { limit })) });
    } catch (error) {
      log.error({ err: error, tenantId: integration.tenantId }, 'Could not poll a mailbox');

      await runAsSystem('record a mailbox failure', () =>
        prisma.integration.update({
          where: { id: integration.id },
          data: { status: 'ERROR', lastError: error.message, lastCheckedAt: new Date() },
        }),
      );

      results.push({ tenantId: integration.tenantId, failed: true, error: error.message });
    }
  }

  return { mailboxes: results.length, results };
}

// =============================================================================

async function requireConnected(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'EMAIL', deletedAt: null },
  });

  if (!integration) throw new NotFoundError('Mailbox');
  if (integration.status !== 'CONNECTED') {
    throw new ConflictError(integration.lastError ?? 'This mailbox is not connected.');
  }

  return integration;
}

/**
 * Claim a message id, once.
 *
 * The unique constraint decides, not a read-then-write: two overlapping polls
 * would both pass a check and both answer.
 */
async function claimMessage(tenantId, messageId) {
  try {
    await runAsSystem('claim an inbound email', () =>
      prisma.processedWebhook.create({
        data: { tenantId, provider: 'EMAIL', externalId: messageId },
      }),
    );
    return true;
  } catch (error) {
    if (error?.code === 'P2002') return false;
    throw error;
  }
}

/** How much this mailbox has said lately, to this sender and in total. */
async function replyCounts(integration, sender) {
  const since = new Date(Date.now() - RATE_WINDOW_MS);

  const [repliesToSender, repliesFromMailbox] = await runAsSystem('count recent replies', () =>
    Promise.all([
      sender
        ? prisma.message.count({
            where: {
              tenantId: integration.tenantId,
              role: 'ASSISTANT',
              createdAt: { gte: since },
              conversation: { channel: 'EMAIL', endUserIdentifier: sender },
            },
          })
        : Promise.resolve(0),
      prisma.message.count({
        where: {
          tenantId: integration.tenantId,
          role: 'ASSISTANT',
          createdAt: { gte: since },
          conversation: { channel: 'EMAIL' },
        },
      }),
    ]),
  );

  return { repliesToSender, repliesFromMailbox };
}

/**
 * Note a message that was deliberately not answered.
 *
 * A log line, not a row: the message stays unread-adjacent in the customer's own
 * inbox either way, and the log is where somebody asking "why did this get no
 * reply" will look. A skip is not a thing to be listed and acted on later — the
 * email itself is still sitting there.
 */
function recordSkip(integration, message, verdict) {
  log.info(
    {
      tenantId: integration.tenantId,
      from: message.from?.address,
      subject: message.subject,
      reason: verdict.reason,
      detail: verdict.detail,
    },
    'Skipped an email',
  );
}

/**
 * Put the subject in front of the question.
 *
 * An email's subject often carries the whole enquiry — "Refund for order
 * A-1024?" with a two-word body. Dropping it loses the question entirely.
 */
function subjectPrefixed(subject, body) {
  const clean = String(subject ?? '').replace(/^(re|fwd?):\s*/i, '').trim();
  if (!clean || body.toLowerCase().includes(clean.toLowerCase())) return body;
  return `${clean}\n\n${body}`;
}

async function markDraft(tenantId, messageId, draft) {
  if (!messageId) return;

  await runAsSystem('mark an email draft', async () => {
    const message = await prisma.message.findFirst({ where: { id: messageId, tenantId } });
    if (!message) return;

    await prisma.message.update({
      where: { id: message.id },
      data: { meta: { ...(message.meta ?? {}), emailDraft: draft } },
    });
  });
}

async function markSent(tenantId, messageId) {
  if (!messageId) return;

  await runAsSystem('mark an email sent', async () => {
    const message = await prisma.message.findFirst({ where: { id: messageId, tenantId } });
    if (!message) return;

    await prisma.message.update({
      where: { id: message.id },
      data: { meta: { ...(message.meta ?? {}), emailSentAt: new Date().toISOString() } },
    });
  });
}

/** Keep the sender's own message id on the stored question. */
async function tagInbound(tenantId, conversationId, message) {
  if (!conversationId) return;

  await runAsSystem('tag an inbound email', async () => {
    const stored = await prisma.message.findFirst({
      where: { tenantId, conversationId, role: 'USER' },
      orderBy: { createdAt: 'desc' },
    });

    if (!stored) return;

    await prisma.message.update({
      where: { id: stored.id },
      data: {
        meta: {
          ...(stored.meta ?? {}),
          emailMessageId: message.messageId,
          emailSubject: message.subject,
          emailFrom: message.from?.address ?? null,
        },
      },
    });
  });
}
