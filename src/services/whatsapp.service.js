import { createHmac, timingSafeEqual } from 'node:crypto';

import { UpstreamError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('whatsapp');

/**
 * The WhatsApp Cloud API (modules 22.02–22.04).
 *
 * ## The one rule that shapes everything
 *
 * Meta allows a business to reply freely **only within 24 hours of the
 * customer's last message**. Outside that window a free-form message is
 * rejected, and the only thing that may be sent is a pre-approved *template*.
 *
 * This is not a rate limit to work around; it is the difference between a
 * support channel and a marketing channel, and Meta enforces it hard. So the
 * window is tracked per conversation, `sendText` refuses outside it rather than
 * discovering the rejection at the API, and templates exist as their own path.
 *
 * A connector that ignored this would work perfectly in testing — where every
 * reply follows a message by seconds — and fail silently in production every
 * time somebody answered an overnight enquiry.
 *
 * ## Per tenant, not per platform
 *
 * Unlike the model providers, these credentials belong to the *customer*: their
 * business account, their phone number, their token. So nothing here reads
 * environment variables — every function takes the credentials it needs, and
 * they come from the tenant's own encrypted integration record.
 */

/** Meta's Graph API version. Pinned: an unpinned version changes under you. */
const GRAPH_VERSION = 'v21.0';

/** How long a customer's message keeps the free-form window open. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Is the free-form window still open?
 *
 * @param {Date|string|null} lastInboundAt  when the customer last wrote
 * @param {Date} [now]
 */
export function withinServiceWindow(lastInboundAt, now = new Date()) {
  if (!lastInboundAt) return false;
  return now.getTime() - new Date(lastInboundAt).getTime() < SERVICE_WINDOW_MS;
}

/**
 * Verify an inbound webhook came from Meta (module 22.02).
 *
 * The signature is an HMAC-SHA256 over the **raw request body**, keyed by the
 * app secret. It must be checked against the exact bytes received: re-serialising
 * the parsed body changes key order and whitespace, and the signature stops
 * matching for reasons nobody can debug.
 *
 * Without this, anybody who learns the URL can make a tenant's agent answer
 * questions that were never asked, on that tenant's bill.
 *
 * @param {object} params
 * @param {string|Buffer} params.rawBody
 * @param {string} params.signature   the `x-hub-signature-256` header
 * @param {string} params.appSecret
 */
export function verifySignature({ rawBody, signature, appSecret }) {
  if (!appSecret || !signature) return false;

  const digest = createHmac('sha256', appSecret)
    .update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody)
    .digest('hex');

  const expected = `sha256=${digest}`;

  const given = Buffer.from(signature, 'utf8');
  const mine = Buffer.from(expected, 'utf8');

  // `timingSafeEqual` throws on a length mismatch, and a wrong length is
  // already an answer.
  if (given.length !== mine.length) return false;
  return timingSafeEqual(given, mine);
}

/**
 * Pull the messages out of a webhook payload (module 22.05).
 *
 * Meta's shape is deeply nested and carries several kinds of event through one
 * endpoint — new messages, delivery receipts, and account changes. This returns
 * only what the agent should react to, and says plainly what it skipped.
 *
 * @param {object} payload
 * @returns {{ messages: Array<object>, statuses: Array<object>, phoneNumberId: string|null }}
 */
export function parseWebhook(payload) {
  const messages = [];
  const statuses = [];
  let phoneNumberId = null;

  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      if (!value) continue;

      // Which of the tenant's numbers this arrived on — the only thing that
      // identifies whose integration it belongs to.
      phoneNumberId ??= value.metadata?.phone_number_id ?? null;

      const profiles = new Map(
        (value.contacts ?? []).map((contact) => [contact.wa_id, contact.profile?.name ?? null]),
      );

      for (const message of value.messages ?? []) {
        messages.push({
          id: message.id,
          from: message.from,
          name: profiles.get(message.from) ?? null,
          type: message.type,
          timestamp: message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date(),
          text: textOf(message),
          /*
           * Kept whole. A voice note or an image is something the agent cannot
           * answer yet, and the raw message is what tells somebody debugging
           * *why* a customer got "I can only read text messages".
           */
          raw: message,
        });
      }

      for (const status of value.statuses ?? []) {
        statuses.push({
          id: status.id,
          status: status.status,
          recipient: status.recipient_id,
          at: status.timestamp ? new Date(Number(status.timestamp) * 1000) : new Date(),
          error: status.errors?.[0]?.title ?? null,
        });
      }
    }
  }

  return { messages, statuses, phoneNumberId };
}

/**
 * The words in a message, whatever kind it is.
 *
 * Text and captions are answerable. A location, a contact card or a sticker is
 * not, and returning an empty string is how the caller knows to say so rather
 * than asking the agent about nothing.
 */
function textOf(message) {
  switch (message.type) {
    case 'text':
      return message.text?.body ?? '';
    case 'button':
      return message.button?.text ?? '';
    case 'interactive':
      return (
        message.interactive?.button_reply?.title ??
        message.interactive?.list_reply?.title ??
        ''
      );
    // A caption is a real question with a picture attached to it.
    case 'image':
    case 'video':
    case 'document':
      return message[message.type]?.caption ?? '';
    default:
      return '';
  }
}

/**
 * Send a free-form message (module 22.03).
 *
 * Only valid inside the 24-hour window — the caller checks that; this is the
 * transport.
 *
 * @param {object} params
 * @param {object} params.credentials  { accessToken, phoneNumberId }
 * @param {string} params.to           the customer's number, digits only
 * @param {string} params.text
 * @param {AbortSignal} [params.signal]
 */
export async function sendText({ credentials, to, text, signal }) {
  return callGraph({
    credentials,
    signal,
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      // Off, deliberately. Meta turns bare URLs into link previews, and a
      // preview of a page the agent merely cited is not what it said.
      text: { preview_url: false, body: truncate(text) },
    },
  });
}

/**
 * Send an approved template (module 22.04).
 *
 * The only thing that may be sent outside the service window, and the reason
 * templates exist at all. Meta approves each one in advance, so the wording
 * cannot be composed at send time — only the variables are filled in.
 *
 * @param {object} params
 * @param {object} params.credentials
 * @param {string} params.to
 * @param {string} params.template     the approved name
 * @param {string} [params.language]
 * @param {string[]} [params.variables] fills `{{1}}`, `{{2}}`… in order
 */
export async function sendTemplate({
  credentials,
  to,
  template,
  language = 'en',
  variables = [],
  signal,
}) {
  return callGraph({
    credentials,
    signal,
    body: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name: template,
        language: { code: language },
        ...(variables.length > 0
          ? {
              components: [
                {
                  type: 'body',
                  parameters: variables.map((value) => ({ type: 'text', text: String(value) })),
                },
              ],
            }
          : {}),
      },
    },
  });
}

/**
 * Mark a message as read.
 *
 * The blue ticks. Cosmetic to us and not to the person waiting — an unread
 * message they sent five minutes ago reads as nobody being there. Failures are
 * swallowed: this must never be the reason a reply does not go out.
 */
export async function markRead({ credentials, messageId, signal }) {
  try {
    await callGraph({
      credentials,
      signal,
      body: { messaging_product: 'whatsapp', status: 'read', message_id: messageId },
    });
  } catch (error) {
    log.warn({ err: error, messageId }, 'Could not mark a message read');
  }
}

/**
 * Check the credentials actually work (module 22.06).
 *
 * Reads the phone number back rather than sending anything — a health check
 * that messaged somebody would be a health check nobody dared run.
 *
 * @param {object} credentials  { accessToken, phoneNumberId }
 */
export async function checkConnection(credentials) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${credentials.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating`;

  let response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${credentials.accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (cause) {
    throw new UpstreamError('whatsapp', cause);
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload?.error?.message ?? `WhatsApp returned ${response.status}`;
    const error = new UpstreamError('whatsapp', new Error(message));
    // Meta's messages are unusually good — "Error validating access token: Session
    // has expired" tells a customer exactly what to do. Passing it through beats
    // any wording invented here.
    error.expose = true;
    error.message = message;
    throw error;
  }

  return {
    displayNumber: payload.display_phone_number ?? null,
    verifiedName: payload.verified_name ?? null,
    /*
     * Meta downgrades a number that gets blocked or reported, and a number at
     * RED stops being able to send. A customer should see that coming rather
     * than find out when their messages stop.
     */
    qualityRating: payload.quality_rating ?? null,
  };
}

// =============================================================================

async function callGraph({ credentials, body, signal }) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${credentials.phoneNumberId}/messages`;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credentials.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(20_000),
    });
  } catch (cause) {
    throw new UpstreamError('whatsapp', cause);
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const detail = payload?.error;
    const error = new UpstreamError(
      'whatsapp',
      new Error(detail?.message ?? `WhatsApp returned ${response.status}`),
    );

    error.expose = true;
    error.message = detail?.message ?? `WhatsApp returned ${response.status}`;
    error.code = detail?.code ?? null;

    /*
     * 131047 is "message failed to send because more than 24 hours have passed".
     * Named because it is the failure a customer will hit most, and the fix — use
     * a template — is not something they would guess from the raw error.
     */
    if (detail?.code === 131047) {
      error.message =
        'WhatsApp will not deliver a free-form message more than 24 hours after the customer ' +
        'last wrote. Send an approved template instead.';
    }

    log.error({ status: response.status, code: detail?.code, detail: detail?.message }, 'Send failed');
    throw error;
  }

  return {
    messageId: payload.messages?.[0]?.id ?? null,
    to: payload.contacts?.[0]?.wa_id ?? null,
  };
}

/**
 * WhatsApp's own limit is 4096 characters.
 *
 * Cut on a word boundary where there is one nearby: a message that stops
 * mid-word looks broken, whereas one that stops mid-sentence looks long.
 */
function truncate(text, limit = 4096) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;

  const cut = value.slice(0, limit - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${lastSpace > limit - 200 ? cut.slice(0, lastSpace) : cut}…`;
}
