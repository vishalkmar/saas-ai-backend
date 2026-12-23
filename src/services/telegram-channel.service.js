import { timingSafeEqual } from 'node:crypto';

import { env } from '../config/env.js';
import { randomToken } from '../lib/crypto.js';
import { UnauthorizedError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runWithContext } from '../lib/request-context.js';
import { storage } from '../lib/storage.js';
import { ALLOWED_UPDATES, botIdOf, callTelegram, parseUpdate, toTelegram } from '../lib/telegram.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { describeInbound, handleInbound, inboundMeta } from './bot-runtime.service.js';
import { ensureConversation, recordMessage } from './conversation-store.js';
import { ask } from './conversation.service.js';
import {
  findByProviderId,
  registerIntegrationCheck,
  registerIntegrationPrepare,
  withCredentials,
} from './integration.service.js';
import { recordUsage } from './usage.service.js';

const log = createLogger('telegram');

/**
 * Telegram as a channel (added 2026-11-18, at the owner's request).
 *
 * Connecting is one field: the token @BotFather gives. From it this derives
 * the bot's id and generates a webhook secret, asks Telegram who the bot is,
 * and then chooses how updates arrive:
 *
 * - **webhook** when the API has a public HTTPS address — Telegram POSTs each
 *   update to `/v1/webhooks/telegram/<botId>` with the secret in a header;
 * - **polling** otherwise (a laptop, a staging box behind a firewall) — the
 *   poller started in `src/index.js` asks Telegram every few seconds.
 *
 * An update then goes the same way a WhatsApp message does: a human takeover
 * or a spam mark holds it for the Inbox; a published bot for this channel
 * runs first; otherwise the agent answers from the knowledge base.
 */

/** Public HTTPS that Telegram can reach — localhost and plain http cannot be. */
export function webhookMode() {
  try {
    const url = new URL(env.API_PUBLIC_URL);
    const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname) || url.hostname.endsWith('.local');
    return url.protocol === 'https:' && !local ? 'webhook' : 'polling';
  } catch {
    return 'polling';
  }
}

export const webhookUrlFor = (botId) =>
  `${env.API_PUBLIC_URL.replace(/\/+$/, '')}/v1/webhooks/telegram/${botId}`;

/** Before saving: derive the bot id, and make the webhook secret once. */
async function prepare(credentials) {
  const botToken = String(credentials.botToken ?? '').trim();
  const botId = botIdOf(botToken);
  if (!botId) {
    throw new ValidationError(
      [
        {
          field: 'botToken',
          message: 'That is not a bot token. It looks like 123456789:AAH… — copy it from @BotFather.',
        },
      ],
      'That token is not in the right format.',
    );
  }
  return {
    ...credentials,
    botToken,
    botId,
    // Kept across re-saves, so an edit does not invalidate a webhook already set.
    webhookSecret: credentials.webhookSecret || randomToken(24),
  };
}

/** Run at connect and on "re-check": who is the bot, and point Telegram at us. */
async function check(credentials) {
  const me = await callTelegram(credentials.botToken, 'getMe');
  const mode = webhookMode();

  if (mode === 'webhook') {
    await callTelegram(credentials.botToken, 'setWebhook', {
      url: webhookUrlFor(credentials.botId),
      secret_token: credentials.webhookSecret,
      allowed_updates: ALLOWED_UPDATES,
    });
  } else {
    // A webhook left over from another deployment would swallow every update.
    await callTelegram(credentials.botToken, 'deleteWebhook', { drop_pending_updates: false });
  }

  // Public detail only: this is stored in `config`, which the hub shows.
  return {
    botUsername: me.username ?? null,
    botName: me.first_name ?? null,
    mode,
    link: me.username ? `https://t.me/${me.username}` : null,
  };
}

registerIntegrationPrepare('TELEGRAM', prepare);
registerIntegrationCheck('TELEGRAM', check);

// =============================================================================
//  Inbound
// =============================================================================

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

/**
 * A webhook delivery from Telegram.
 *
 * An unknown bot is acknowledged and dropped (Telegram retries anything that
 * is not 2xx, for a day, at a bot that was disconnected). A known bot with the
 * wrong secret is refused: it is somebody guessing the URL.
 */
export async function receiveWebhook({ botId, secret, update }) {
  const integration = await findByProviderId('TELEGRAM', 'botId', String(botId));
  if (!integration) {
    log.warn({ botId }, 'A Telegram update arrived for a bot nobody has connected');
    return { accepted: 0 };
  }

  const trusted = await withCredentials(integration, (credentials) =>
    sameSecret(secret, credentials.webhookSecret),
  );
  if (!trusted) {
    log.error({ tenantId: integration.tenantId, botId }, 'Rejected a Telegram update with the wrong secret');
    throw new UnauthorizedError('This request could not be verified.');
  }

  const accepted = await processUpdate(integration, update, { wait: false });
  return { accepted: accepted ? 1 : 0 };
}

/**
 * Claim and answer one update. With `wait: false` (webhooks) the answer runs
 * after the response, because Telegram wants a quick 200.
 *
 * @returns {Promise<boolean>} whether it was new and answerable
 */
export async function processUpdate(integration, update, { wait = true } = {}) {
  const parsed = parseUpdate(update);
  if (!parsed) return false;

  const isNew = await claimUpdate(integration, parsed.updateId);
  if (!isNew) return false;

  const context = {
    tenantId: integration.tenantId,
    actorType: 'END_USER',
    requestId: `tg:${parsed.updateId}`,
  };
  const work = runWithContext(context, () => answer(integration, parsed)).catch((error) =>
    log.error({ err: error, tenantId: integration.tenantId }, 'Failed to answer a Telegram message'),
  );
  if (wait) await work;
  return true;
}

async function claimUpdate(integration, updateId) {
  try {
    await runAsSystem('claim a Telegram update', () =>
      prisma.processedWebhook.create({
        data: {
          tenantId: integration.tenantId,
          provider: 'TELEGRAM',
          externalId: `${integration.id}:${updateId}`,
        },
      }),
    );
    return true;
  } catch (error) {
    if (error?.code === 'P2002') return false;
    throw error;
  }
}

/** Send text to a chat. */
export function sendText(integration, chatId, text) {
  return withCredentials(integration, (credentials) =>
    callTelegram(credentials.botToken, 'sendMessage', { chat_id: chatId, text: String(text).slice(0, 4096) }),
  );
}

/**
 * Send a channel-neutral bot message (the runtime's `deliver` calls this).
 * An uploaded file goes as multipart; everything else is one JSON call.
 */
export async function sendBotMessage(integration, chatId, message) {
  return withCredentials(integration, async (credentials) => {
    const call = toTelegram(chatId, message);
    if (!call.upload) return callTelegram(credentials.botToken, call.method, call.body);

    const form = new FormData();
    for (const [key, value] of Object.entries(call.body)) form.append(key, String(value));
    const bytes = await storage().get(message.mediaKey);
    form.append(call.upload.field, new Blob([bytes], { type: message.mimeType }), message.filename || 'file');
    return callTelegram(credentials.botToken, call.method, form);
  });
}

const UNREADABLE = {
  image: 'Thanks for the picture. I can only read text here — could you type your question?',
  video: 'Thanks for the video. I can only read text here — could you type your question?',
  audio: 'I cannot listen to voice notes yet. Could you type your question?',
  document: 'Thanks for the file. I can only read text here — could you type your question?',
};

async function answer(integration, parsed) {
  const { tenantId } = integration;
  const { agentId } = integration;

  if (parsed.callbackQueryId) {
    // Stops the button's spinner. Failing to is cosmetic, never a reason to stop.
    await withCredentials(integration, (credentials) =>
      callTelegram(credentials.botToken, 'answerCallbackQuery', {
        callback_query_id: parsed.callbackQueryId,
      }),
    ).catch(() => undefined);
  }

  const contact = { id: parsed.chatId, name: parsed.name };
  const inbound = {
    text: parsed.text,
    replyId: parsed.replyId,
    type: parsed.type,
    location: parsed.location,
    externalId: `tg:${parsed.updateId}`,
  };

  const existing = await runAsSystem('find the Telegram conversation', () =>
    prisma.conversation.findFirst({
      where: { tenantId, channel: 'TELEGRAM', externalId: parsed.chatId },
      select: { id: true, humanTakeover: true, isSpam: true },
    }),
  );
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

  const bot = await handleInbound({
    tenantId,
    channel: 'TELEGRAM',
    integration,
    agentId,
    contact,
    message: inbound,
  }).catch((error) => {
    log.error({ err: error, tenantId }, 'The bot layer failed on Telegram; falling back to the agent');
    return { handled: false };
  });
  if (bot.handled) return;

  if (!parsed.text.trim()) {
    const conversation = await ensureConversation({ tenantId, agentId, channel: 'TELEGRAM', contact });
    if (conversation) {
      await recordMessage({
        tenantId,
        conversationId: conversation.id,
        role: 'USER',
        content: describeInbound(inbound),
        meta: inboundMeta(inbound, 'contact'),
      });
    }
    const text =
      UNREADABLE[parsed.type] ?? 'I can only read text messages here — could you type your question?';
    await sendText(integration, parsed.chatId, text);
    if (conversation) {
      await recordMessage({
        tenantId,
        conversationId: conversation.id,
        role: 'ASSISTANT',
        content: text,
        meta: { source: 'agent' },
      });
    }
    return;
  }

  // "Typing…" while the agent thinks. Cosmetic, so never awaited for errors.
  void withCredentials(integration, (credentials) =>
    callTelegram(credentials.botToken, 'sendChatAction', { chat_id: parsed.chatId, action: 'typing' }),
  ).catch(() => undefined);

  const result = await ask({
    tenantId,
    agentId,
    question: parsed.text,
    channel: 'TELEGRAM',
    externalId: parsed.chatId,
    endUser: { identifier: parsed.chatId, name: parsed.name, meta: { channel: 'telegram' } },
  });

  await sendText(integration, parsed.chatId, result.answer);

  await recordUsage({
    tenantId,
    agentId,
    conversationId: result.conversationId,
    metric: 'MESSAGES',
    quantity: 1,
    unit: 'messages',
    channel: 'telegram',
    actorType: 'END_USER',
    resourceType: 'conversation',
    resourceId: result.conversationId,
    idempotencyKey: result.messageId ? `message:${result.messageId}` : undefined,
    meta: { channel: 'telegram', answered: result.answered, reason: result.reason },
  });
}

// =============================================================================
//  Polling, for a deployment Telegram cannot reach
// =============================================================================

let timer = null;
let polling = false;

/**
 * One pass over every Telegram bot in polling mode. The offset Telegram needs
 * ("everything after update N") is kept in the integration's config, so a
 * restart neither repeats nor loses updates — and `claimUpdate` makes a repeat
 * harmless anyway.
 */
export async function pollOnce() {
  if (polling) return { bots: 0, updates: 0 };
  polling = true;
  let updates = 0;
  try {
    const bots = await runAsSystem('find Telegram bots to poll', () =>
      prisma.integration.findMany({ where: { type: 'TELEGRAM', status: 'CONNECTED', deletedAt: null } }),
    );
    for (const integration of bots.filter((bot) => bot.config?.mode === 'polling')) {
      const offset = Number(integration.config?.offset ?? 0);
      let batch = [];
      try {
        batch = await withCredentials(integration, (credentials) =>
          callTelegram(credentials.botToken, 'getUpdates', {
            offset,
            timeout: 0,
            allowed_updates: ALLOWED_UPDATES,
          }),
        );
      } catch (error) {
        log.warn({ err: error.message, integrationId: integration.id }, 'Telegram polling failed');
        continue;
      }
      if (!batch.length) continue;

      for (const update of batch) {
        await processUpdate(integration, update, { wait: true });
        updates += 1;
      }
      const next = batch.at(-1).update_id + 1;
      await runAsSystem('remember the Telegram offset', () =>
        prisma.integration.update({
          where: { id: integration.id },
          data: { config: { ...(integration.config ?? {}), offset: next } },
        }),
      );
    }
    return { bots: bots.length, updates };
  } finally {
    // A module-level guard against overlapping passes, released by the pass that took it.
    // eslint-disable-next-line require-atomic-updates
    polling = false;
  }
}

/** Started by `src/index.js` on every instance; a no-op where no bot polls. */
export function startTelegramPoller(intervalMs = 3_000) {
  if (timer || webhookMode() === 'webhook') return;
  timer = setInterval(() => {
    void pollOnce().catch((error) => log.error({ err: error }, 'Telegram poller pass failed'));
  }, intervalMs);
  timer.unref?.();
  log.info('Telegram poller started (no public HTTPS address, so updates are fetched rather than pushed)');
}

export function stopTelegramPoller() {
  if (timer) clearInterval(timer);
  timer = null;
}
