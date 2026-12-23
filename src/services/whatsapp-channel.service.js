import { env } from '../config/env.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runWithContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { describeInbound, handleInbound, inboundMeta } from './bot-runtime.service.js';
import { ensureConversation, recordMessage } from './conversation-store.js';
import { ask } from './conversation.service.js';
import { findByProviderId, registerIntegrationCheck, withCredentials } from './integration.service.js';
import { recordUsage } from './usage.service.js';
import {
  checkConnection,
  markRead,
  parseWebhook,
  sendTemplate,
  sendText,
  verifySignature,
  withinServiceWindow,
} from './whatsapp.service.js';

const log = createLogger('whatsapp-channel');

/**
 * WhatsApp as a way in to the agent (module 22.05).
 *
 * ## The channel is thin, deliberately
 *
 * A WhatsApp message is a question. `ask()` answers it with the same retrieval,
 * the same persona, the same guardrails and the same refusal as the playground
 * and the widget — and the answer goes back down the same number it came from.
 *
 * Everything specific to WhatsApp lives in two places: the transport
 * (`whatsapp.service.js`) and the rules Meta imposes (the service window, the
 * 4096-character limit, message ids that must not be processed twice). None of
 * it reaches the agent.
 *
 * ## Every webhook is a retry waiting to happen
 *
 * Meta redelivers anything it does not get a fast 200 for, and it defines "fast"
 * generously in its own favour. So this acknowledges immediately and answers
 * afterwards, and every message is keyed on the id Meta gave it — a duplicate
 * is dropped rather than answered twice.
 *
 * Answering twice is not a cosmetic problem: it is two model calls, two entries
 * in a customer's transcript, and two notifications on somebody's phone.
 */

/** Registered here so `integration.service.js` imports no channel. */
registerIntegrationCheck('WHATSAPP', checkConnection);

/**
 * Complete Meta's subscription handshake (module 22.02).
 *
 * Meta GETs the webhook URL once with a challenge and the verify token the
 * customer typed into both ends. Echoing the challenge back is what turns the
 * subscription on.
 *
 * @param {object} query  `hub.mode`, `hub.verify_token`, `hub.challenge`
 * @returns {Promise<string>} the challenge to echo
 */
export async function verifySubscription(query) {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];

  if (mode !== 'subscribe' || !token) throw new NotFoundError('Subscription');

  /*
   * The token identifies which tenant is being verified — it is the only thing
   * in the request that could. Searched across tenants deliberately, which is
   * why it runs as the system.
   */
  const integration = await runAsSystem('verify a WhatsApp subscription', async () => {
    const candidates = await prisma.integration.findMany({
      where: { type: 'WHATSAPP', deletedAt: null },
    });

    for (const candidate of candidates) {
      const match = await withCredentials(candidate, async (credentials) =>
        credentials.verifyToken === token ? candidate : null,
      ).catch(() => null);

      if (match) return match;
    }

    return null;
  });

  if (!integration) {
    log.warn('A WhatsApp verification arrived with a token no workspace uses');
    throw new NotFoundError('Subscription');
  }

  log.info({ tenantId: integration.tenantId }, 'WhatsApp subscription verified');
  return String(challenge ?? '');
}

/**
 * Handle an inbound webhook.
 *
 * Returns as soon as the payload is understood; answering happens after, so
 * Meta gets its 200 inside its retry window whatever the agent does.
 *
 * @param {object} params
 * @param {object} params.payload
 * @param {string|Buffer} params.rawBody
 * @param {string} params.signature
 * @returns {Promise<{ accepted: number, skipped: number }>}
 */
export async function receiveWebhook({ payload, rawBody, signature }) {
  const { messages, statuses, phoneNumberId } = parseWebhook(payload);

  if (!phoneNumberId) {
    // An account-level change, or a shape this build does not read. Meta must
    // still be told the delivery worked, or it will retry forever.
    log.debug('A WhatsApp webhook arrived with no phone number in it');
    return { accepted: 0, skipped: 0 };
  }

  const integration = await findByProviderId('WHATSAPP', 'phoneNumberId', phoneNumberId);

  if (!integration) {
    log.warn({ phoneNumberId }, 'A WhatsApp message arrived for a number nobody has connected');
    return { accepted: 0, skipped: messages.length };
  }

  /*
   * The signature is checked against *this tenant's* app secret, after the
   * number identified them.
   *
   * It cannot be checked earlier: one endpoint serves every customer, and each
   * has their own secret. A build that used a platform-wide secret here would
   * let any connected customer forge messages for any other.
   */
  const trusted = await withCredentials(integration, async (credentials) =>
    verifySignature({ rawBody, signature, appSecret: credentials.appSecret }),
  );

  if (!trusted) {
    log.error({ tenantId: integration.tenantId, phoneNumberId }, 'Rejected an unsigned WhatsApp webhook');
    throw new ValidationError(
      [{ field: 'signature', message: 'The signature did not match.' }],
      'This request could not be verified.',
    );
  }

  await recordStatuses(integration, statuses);

  let accepted = 0;
  let skipped = 0;

  for (const message of messages) {
    const isNew = await claimMessage(integration.tenantId, message.id);

    if (!isNew) {
      // Meta redelivered something already answered.
      skipped += 1;
      continue;
    }

    accepted += 1;

    /*
     * Answered inside a tenant context, and this is not optional.
     *
     * A webhook has no authenticated request behind it, so nothing has set one
     * — and every tenant-scoped query inside `ask()` is denied by default.
     * Without this the reply fails, the customer sees silence, and the only
     * trace is a scope error in the logs.
     *
     * `END_USER` because that is literally who is on the other end: a member of
     * the public messaging a business, with no account here.
     */
    const context = {
      tenantId: integration.tenantId,
      actorType: 'END_USER',
      requestId: `wa:${message.id}`,
    };

    // Not awaited: the reply takes seconds and Meta wants its 200 now. A failure
    // is logged and the customer sees no reply, which is the same outcome as a
    // failure it had waited for — but without a retry storm on top.
    void runWithContext(context, () => answer(integration, message)).catch((error) =>
      log.error({ err: error, messageId: message.id }, 'Failed to answer a WhatsApp message'),
    );
  }

  return { accepted, skipped };
}

/**
 * Answer one message.
 *
 * @param {object} integration  a raw row
 * @param {object} message      from `parseWebhook`
 */
async function answer(integration, message) {
  const { tenantId } = integration;
  let { agentId } = integration;

  await withCredentials(integration, (credentials) => markRead({ credentials, messageId: message.id }));

  const contact = { id: message.from, name: message.name };
  const inbound = {
    text: message.text,
    replyId: message.replyId,
    type: message.type,
    location: message.location,
    media: message.media,
    externalId: message.id,
  };

  /*
   * A teammate has taken this conversation over, or marked the contact as
   * spam (Phase 39). The message goes to the inbox and nothing automated
   * answers it — a bot or the agent talking over a person is worse than either.
   */
  const existing = await prisma.conversation.findFirst({
    where: { tenantId, channel: 'WHATSAPP', externalId: message.from },
    select: { id: true, humanTakeover: true, isSpam: true, endUserMeta: true },
  });
  if (existing?.endUserMeta?.botAssignedAgentId) {
    const assigned = await prisma.agent.findFirst({
      where: { id: existing.endUserMeta.botAssignedAgentId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (assigned) agentId = assigned.id;
  }
  if (existing && (existing.humanTakeover || existing.isSpam)) {
    await recordMessage({
      tenantId,
      conversationId: existing.id,
      role: 'USER',
      content: describeInbound(inbound),
      meta: inboundMeta(inbound, existing.isSpam ? 'spam' : 'held'),
    });
    return;
  }

  /*
   * Bots first (Phase 38). A contact part-way through a bot is answering it,
   * and a message matching a live bot's trigger starts one; either way the
   * agent stays out of it. A workspace with no live bots is unaffected.
   *
   * If the bot layer itself breaks before it has taken the message, the agent
   * still answers — a bug in a flow must not turn into silence.
   */
  const bot = await handleInbound({
    tenantId,
    channel: 'WHATSAPP',
    integration,
    agentId,
    contact,
    message: inbound,
  }).catch((error) => {
    log.error({ err: error, messageId: message.id }, 'The bot layer failed; falling back to the agent');
    return { handled: false };
  });

  if (bot.handled) return;

  /*
   * Something the agent cannot read — a voice note, a location, a sticker.
   * Saying so is far better than silence, which reads as the business ignoring
   * them, and better than asking the agent about an empty string.
   */
  if (!message.text.trim()) {
    // Kept for the inbox (Phase 39): a teammate can see the photo or voice note
    // the agent could not.
    const conversation = await ensureConversation({ tenantId, agentId, channel: 'WHATSAPP', contact });
    if (conversation) {
      await recordMessage({
        tenantId,
        conversationId: conversation.id,
        role: 'USER',
        content: describeInbound(inbound),
        meta: inboundMeta(inbound, 'contact'),
      });
    }
    const text = unreadableReply(message.type);
    const sent = await reply(integration, message.from, text);
    if (conversation) {
      await recordMessage({
        tenantId,
        conversationId: conversation.id,
        role: 'ASSISTANT',
        content: text,
        meta: { source: 'agent', ...deliveryMeta(sent) },
      });
    }
    return;
  }

  const result = await ask({
    tenantId,
    agentId,
    question: message.text,
    channel: 'WHATSAPP',
    // Meta's own id for this customer, which is what makes the next message
    // land in the same conversation.
    externalId: message.from,
    endUser: { identifier: message.from, name: message.name, meta: { channel: 'whatsapp' } },
  });

  await recordInbound(tenantId, result.conversationId, message);
  const sent = await reply(integration, message.from, result.answer);

  // Metered straight after the send, as before Phase 39: billing comes first,
  // the inbox's delivery ticks after.
  await recordUsage({
    tenantId,
    agentId,
    conversationId: result.conversationId,
    metric: 'MESSAGES',
    quantity: 1,
    unit: 'messages',
    channel: 'whatsapp',
    actorType: 'END_USER',
    resourceType: 'conversation',
    resourceId: result.conversationId,
    idempotencyKey: result.messageId ? `message:${result.messageId}` : undefined,
    meta: { channel: 'whatsapp', answered: result.answered, reason: result.reason },
  });

  await tagLatest(tenantId, result.conversationId, 'ASSISTANT', deliveryMeta(sent));
}

/**
 * Send a reply, honouring the service window.
 *
 * @param {object} integration
 * @param {string} to
 * @param {string} text
 */
export async function reply(integration, to, text) {
  return withCredentials(integration, (credentials) => sendText({ credentials, to, text }));
}

/**
 * Send an approved template (module 22.04).
 *
 * The only way to reach somebody outside the 24-hour window, so this is
 * deliberately a separate, deliberate act rather than a fallback `sendText`
 * reaches for on its own — a template goes out under the customer's Meta
 * account and against their template quality rating.
 */
export async function sendApprovedTemplate({ tenantId, to, template, language, variables }) {
  const integration = await requireConnected(tenantId);

  return withCredentials(integration, (credentials) =>
    sendTemplate({ credentials, to, template, language, variables }),
  );
}

/**
 * A test message, for the setup screen (module 22.07).
 *
 * Refused outside the service window with an explanation rather than a raw Meta
 * error, because "131047" is not something a customer can act on — and this is
 * the exact moment they will first meet the rule.
 */
export async function sendTestMessage({ tenantId, to, text }) {
  const integration = await requireConnected(tenantId);

  const conversation = await prisma.conversation.findFirst({
    where: { tenantId, channel: 'WHATSAPP', externalId: to },
    orderBy: { updatedAt: 'desc' },
    select: { updatedAt: true },
  });

  const lastInbound = await lastInboundAt(tenantId, to);

  if (!withinServiceWindow(lastInbound)) {
    throw new ConflictError(
      lastInbound
        ? 'WhatsApp only allows a free-form message within 24 hours of the customer’s last one. ' +
            'Ask them to message you again, or send an approved template.'
        : 'WhatsApp will not let a business message somebody first. Send a message to your ' +
            'number from that phone, then try again.',
      { lastInboundAt: lastInbound, lastConversationAt: conversation?.updatedAt ?? null },
    );
  }

  const sent = await withCredentials(integration, (credentials) => sendText({ credentials, to, text }));

  log.info({ tenantId, to }, 'Sent a WhatsApp test message');
  return sent;
}

/** Whether this workspace can currently send. */
export async function whatsappStatus(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'WHATSAPP', deletedAt: null },
    include: { agent: { select: { id: true, name: true } } },
  });

  /*
   * The callback URL is built here, from the server's own configured public
   * address.
   *
   * The browser cannot work it out: it knows the address of the dashboard,
   * which on a real deployment is a different host from the API — and Meta
   * needs the one it can actually reach. Guessing it in the UI is how a
   * customer ends up pasting a URL that resolves to nothing.
   */
  const webhookUrl = `${env.API_PUBLIC_URL.replace(/\/+$/, '')}/v1/webhooks/whatsapp`;

  if (!integration) {
    return { connected: false, reason: 'WhatsApp is not connected.', webhookUrl };
  }

  return {
    connected: integration.status === 'CONNECTED',
    status: integration.status,
    agent: integration.agent,
    lastError: integration.lastError,
    lastCheckedAt: integration.lastCheckedAt,
    webhookUrl,
    ...(integration.config ?? {}),
  };
}

// =============================================================================

async function requireConnected(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'WHATSAPP', deletedAt: null },
  });

  if (!integration) throw new NotFoundError('WhatsApp connection');

  if (integration.status !== 'CONNECTED') {
    throw new ConflictError(
      integration.lastError ?? 'This WhatsApp connection has not been verified. Check it and try again.',
    );
  }

  return integration;
}

/**
 * Claim a message id, once.
 *
 * The unique constraint does the work rather than a read-then-write: two
 * redeliveries arriving at the same moment would both pass a check and both be
 * answered. A constraint violation is the second one losing, which is exactly
 * what should happen.
 */
async function claimMessage(tenantId, providerMessageId) {
  try {
    await runAsSystem('claim an inbound WhatsApp message', () =>
      prisma.processedWebhook.create({
        data: { tenantId, provider: 'WHATSAPP', externalId: providerMessageId },
      }),
    );
    return true;
  } catch (error) {
    // P2002 is the unique constraint: somebody already has it.
    if (error?.code === 'P2002') return false;
    throw error;
  }
}

/** When this customer last wrote, which is what opens the service window. */
async function lastInboundAt(tenantId, from) {
  const conversation = await prisma.conversation.findFirst({
    where: { tenantId, channel: 'WHATSAPP', externalId: from },
    select: { id: true },
  });

  if (!conversation) return null;

  const message = await prisma.message.findFirst({
    where: { tenantId, conversationId: conversation.id, role: 'USER' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  return message?.createdAt ?? null;
}

/**
 * Keep Meta's id on the message we stored.
 *
 * It is the only way to tie a delivery receipt — or a complaint — back to a
 * line in a transcript.
 */
async function recordInbound(tenantId, conversationId, message) {
  await tagLatest(tenantId, conversationId, 'USER', {
    whatsappMessageId: message.id,
    whatsappType: message.type,
    ...(message.media ? { media: message.media } : {}),
  });
}

/** Merge `extra` into the meta of the latest message with this role. */
async function tagLatest(tenantId, conversationId, role, extra) {
  if (!conversationId || Object.keys(extra).length === 0) return;

  await runAsSystem('tag a WhatsApp message', async () => {
    const stored = await prisma.message.findFirst({
      where: { tenantId, conversationId, role },
      orderBy: { createdAt: 'desc' },
      select: { id: true, meta: true },
    });

    if (!stored) return;

    await prisma.message.update({
      where: { id: stored.id },
      data: { meta: { ...(stored.meta ?? {}), ...extra } },
    });
  });
}

/** What a sent message needs so its delivery receipts can find it (the inbox ticks). */
export function deliveryMeta(sent) {
  return sent?.messageId ? { whatsappMessageId: sent.messageId, deliveryStatus: 'sent' } : {};
}

const STATUS_RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };

/**
 * Move a sent message's ticks forward (Phase 39). Never backwards: Meta can
 * deliver "delivered" after "read", and the later receipt must not undo it.
 * Searched over the last week only — receipts arrive within seconds or minutes.
 */
async function applyStatus(tenantId, status) {
  await runAsSystem('record a WhatsApp delivery receipt', async () => {
    const stored = await prisma.message.findFirst({
      where: {
        tenantId,
        createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
        meta: { path: ['whatsappMessageId'], equals: status.id },
      },
      select: { id: true, meta: true },
    });
    if (!stored) return;
    const current = STATUS_RANK[stored.meta?.deliveryStatus] ?? 0;
    if ((STATUS_RANK[status.status] ?? 0) <= current) return;

    await prisma.message.update({
      where: { id: stored.id },
      data: {
        meta: {
          ...(stored.meta ?? {}),
          deliveryStatus: status.status,
          ...(status.error ? { deliveryError: status.error } : {}),
        },
      },
    });
  });
}

/**
 * Delivery receipts.
 *
 * Recorded rather than acted on: "delivered" and "read" are what a customer
 * looks at when they ask why somebody never replied, and `failed` is the only
 * signal that a number has stopped accepting messages.
 */
async function recordStatuses(integration, statuses) {
  for (const status of statuses) {
    if (!STATUS_RANK[status.status]) continue;
    await applyStatus(integration.tenantId, status).catch((error) =>
      log.warn({ err: error, statusId: status.id }, 'Could not record a WhatsApp delivery receipt'),
    );
  }

  const failures = statuses.filter((status) => status.status === 'failed');

  if (failures.length > 0) {
    log.warn(
      { tenantId: integration.tenantId, count: failures.length, first: failures[0].error },
      'WhatsApp reported failed deliveries',
    );
  }
}

function unreadableReply(type) {
  switch (type) {
    case 'audio':
      return 'Sorry, I can only read written messages at the moment — could you type that?';
    case 'location':
      return 'Thanks. I can only read written messages, so could you tell me what you need?';
    case 'sticker':
      return 'Could you put that into words for me?';
    default:
      return 'Sorry, I can only read written messages at the moment — could you type that?';
  }
}
