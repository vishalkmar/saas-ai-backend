import { env, isTest } from '../config/env.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';

const log = createLogger('mailer');

const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const SEND_TIMEOUT_MS = 15_000;

/**
 * Transactional email through Brevo.
 *
 * Uses Brevo's **HTTP API** rather than its SMTP relay. Two reasons: the API
 * returns a `messageId` synchronously, which is what `EmailLog` needs to
 * reconcile deliveries and webhooks in Phase 10; and it needs no long-lived
 * connection, which matters on serverless-style hosting where a pooled SMTP
 * socket dies between invocations.
 *
 * Phase 2 uses this for password-reset mail only. Phase 10 layers the template
 * engine, `EmailLog` persistence and the retry queue on top — this module stays
 * the single place that actually talks to the provider.
 */

/** @type {Array<{to: string, subject: string, html: string, tag?: string}>} */
export const sentMailbox = [];

/**
 * `"AI Agent Platform <no-reply@example.com>"` → `{ name, email }`.
 * Brevo rejects a sender that is not verified in the account, so this must
 * resolve to exactly the verified address.
 */
function parseAddress(value) {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value ?? '');
  if (match) return { name: match[1].trim() || undefined, email: match[2].trim() };
  return { email: (value ?? '').trim() };
}

export function isMailConfigured() {
  return Boolean(env.BREVO_API_KEY);
}

/**
 * @param {object} params
 * @param {string|string[]} params.to
 * @param {string} params.subject
 * @param {string} params.html
 * @param {string} [params.text]        plain-text alternative
 * @param {string} [params.tag]         Brevo tag, for per-flow delivery stats
 * @returns {Promise<{messageId: string|null, skipped?: boolean}>}
 */
export async function sendMail({ to, subject, html, text, tag }) {
  const recipients = (Array.isArray(to) ? to : [to]).map((email) => ({ email }));

  if (isTest) {
    // Tests assert on what *would* have been sent; they must never make a
    // network call, and must never depend on a live API key.
    // `tag` is captured too: it is the stable identifier for *which* email this
    // is, and asserting on a subject line means a copy change breaks tests that
    // are not about copy.
    sentMailbox.push({ to: recipients.map((r) => r.email).join(','), subject, html, tag });
    return { messageId: 'test-message-id' };
  }

  if (!isMailConfigured()) {
    // A missing key must not crash a flow that is otherwise fine — a password
    // reset still creates a valid token. It is logged loudly instead.
    log.error({ subject, to: recipients }, 'BREVO_API_KEY not set — email not sent');
    return { messageId: null, skipped: true };
  }

  const sender = parseAddress(env.EMAIL_FROM);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);

  try {
    const response = await fetch(BREVO_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'api-key': env.BREVO_API_KEY,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        sender,
        to: recipients,
        subject,
        htmlContent: html,
        ...(text ? { textContent: text } : {}),
        ...(env.EMAIL_REPLY_TO ? { replyTo: parseAddress(env.EMAIL_REPLY_TO) } : {}),
        ...(tag ? { tags: [tag] } : {}),
      }),
    });

    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      log.error(
        { status: response.status, code: payload?.code, message: payload?.message, subject },
        'Brevo rejected the message',
      );
      throw new UpstreamError('Brevo');
    }

    log.info({ messageId: payload?.messageId, subject, tag }, 'Email sent');
    return { messageId: payload?.messageId ?? null };
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    if (error.name === 'AbortError') {
      log.error({ subject }, 'Brevo request timed out');
    } else {
      log.error({ err: error, subject }, 'Brevo request failed');
    }
    throw new UpstreamError('Brevo', error);
  } finally {
    clearTimeout(timeout);
  }
}
