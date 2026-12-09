import { simpleParser } from 'mailparser';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';

import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import { assertPublicHost, tlsName } from './url-guard.js';

const log = createLogger('mailbox');

/**
 * Reading and sending as somebody else's mailbox (modules 23.01, 23.02).
 *
 * ## Two protocols, because email is two protocols
 *
 * IMAP reads, SMTP sends, and they are separate servers with separate ports and
 * often separate credentials. A customer connecting Gmail gives one app
 * password that works for both; a customer on a corporate Exchange gives two
 * different hosts. So both are configured independently and neither assumes the
 * other.
 *
 * ## Connections are opened per operation, not held
 *
 * An IMAP connection is stateful and long-lived by design, and holding one per
 * tenant would mean a connection pool keyed by customer, reconnect logic, and a
 * process that cannot be restarted without dropping them all. Polling every few
 * minutes and closing afterwards costs one handshake per poll and removes every
 * one of those problems.
 *
 * That is a real trade: push (IMAP IDLE) is faster. It is worth revisiting when
 * somebody needs sub-minute replies, and not before.
 *
 * ## Nothing here knows what an agent is
 *
 * This module moves bytes. What to reply, whether to reply at all, and how to
 * thread it are decided in `email-channel.service.js`, where the rules about
 * loops and quiet hours live.
 */

/** A poll should never hang a job. */
const CONNECT_TIMEOUT_MS = 20_000;

/**
 * @typedef {object} MailboxCredentials
 * @property {string} imapHost
 * @property {number} imapPort
 * @property {string} imapUser
 * @property {string} imapPassword
 * @property {string} smtpHost
 * @property {number} smtpPort
 * @property {string} smtpUser
 * @property {string} smtpPassword
 * @property {string} fromAddress   what recipients see
 * @property {string} [fromName]
 */

/**
 * Fetch messages that have not been read yet (module 23.01).
 *
 * ## Why `\Seen` is the marker, and what that costs
 *
 * The alternative is remembering the last UID we handled. That breaks the first
 * time a mailbox is recreated or migrated — UIDs reset, and the connector
 * either replays the whole mailbox or silently skips everything.
 *
 * Using the unread flag means a human reading the mailbox in their own client
 * marks a message read and the agent never sees it. That is arguably correct
 * behaviour — somebody already dealt with it — and it is the failure a customer
 * can understand, rather than a duplicate reply to a three-year-old thread.
 *
 * @param {MailboxCredentials} credentials
 * @param {{ limit?: number, mailbox?: string, markSeen?: boolean }} [options]
 * @returns {Promise<Array<object>>} parsed messages, oldest first
 */
export async function fetchUnread(credentials, { limit = 25, mailbox = 'INBOX', markSeen = true } = {}) {
  const client = await imapClient(credentials);
  const messages = [];

  try {
    await client.connect();
    const lock = await client.getMailboxLock(mailbox);

    try {
      const uids = await client.search({ seen: false }, { uid: true });

      /*
       * Oldest first, and capped.
       *
       * A mailbox that has been sitting unread for a month should not produce a
       * hundred simultaneous model calls the moment it is connected — and
       * answering the oldest first is the order a person would work in.
       */
      const batch = (uids ?? []).slice(0, limit);

      for (const uid of batch) {
        const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!message?.source) continue;

        const parsed = await simpleParser(message.source);
        messages.push(shape(parsed, uid));

        /*
         * Marked read only after it has been parsed. A message that cannot be
         * parsed stays unread, so the next poll tries again rather than
         * silently dropping somebody's enquiry.
         */
        if (markSeen) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      }
    } finally {
      lock.release();
    }
  } catch (cause) {
    throw new UpstreamError('imap', cause);
  } finally {
    // `logout` is the polite close; a failure here is not worth surfacing over
    // messages that were fetched successfully.
    await client.logout().catch(() => {});
  }

  log.debug({ count: messages.length, mailbox }, 'Fetched unread mail');
  return messages;
}

/**
 * Check the mailbox is reachable, without reading anything (module 23.06).
 *
 * Both halves, because a customer who gets IMAP right and SMTP wrong would
 * otherwise see "connected" and then silence.
 *
 * @param {MailboxCredentials} credentials
 */
export async function checkMailbox(credentials) {
  const detail = {};

  const client = await imapClient(credentials);
  try {
    await client.connect();
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    detail.inboxMessages = box.exists ?? 0;
    detail.imap = 'ok';
  } catch (cause) {
    throw exposeMailError('imap', cause);
  } finally {
    await client.logout().catch(() => {});
  }

  try {
    await (await transport(credentials)).verify();
    detail.smtp = 'ok';
  } catch (cause) {
    throw exposeMailError('smtp', cause);
  }

  detail.address = credentials.fromAddress;
  return detail;
}

/**
 * Send a reply, threaded into the conversation it belongs to (module 23.02).
 *
 * ## The headers are the whole job
 *
 * `In-Reply-To` and `References` are what make a reply appear inside the
 * original thread rather than as a new message. Without them the recipient sees
 * a disconnected email quoting something they have to go and find, which reads
 * as an automated system rather than an answer.
 *
 * `Auto-Submitted: auto-replied` is the one that protects everybody else: it is
 * how the *other* side's loop protection knows not to reply to us. Omitting it
 * is how two auto-responders send each other ten thousand emails overnight.
 *
 * @param {MailboxCredentials} credentials
 * @param {object} message
 * @param {string} message.to
 * @param {string} message.subject
 * @param {string} message.text
 * @param {string} [message.html]
 * @param {string} [message.inReplyTo]   the Message-ID being answered
 * @param {string[]} [message.references]
 */
export async function sendReply(credentials, { to, subject, text, html, inReplyTo, references = [] }) {
  try {
    const info = await (await transport(credentials)).sendMail({
      from: credentials.fromName
        ? { name: credentials.fromName, address: credentials.fromAddress }
        : credentials.fromAddress,
      to,
      subject,
      text,
      ...(html ? { html } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length > 0 ? { references } : {}),
      headers: {
        /*
         * RFC 3834. Every one of these tells a well-behaved mail system that
         * this is a machine talking, and not to answer it.
         */
        'Auto-Submitted': 'auto-replied',
        'X-Auto-Response-Suppress': 'All',
        Precedence: 'auto_reply',
      },
    });

    log.info({ to, messageId: info.messageId }, 'Sent an email reply');
    return { messageId: info.messageId, accepted: info.accepted ?? [] };
  } catch (cause) {
    throw exposeMailError('smtp', cause);
  }
}

// =============================================================================

/*
 * Security phase: a customer's mail server must be on the public internet, and
 * the connection goes to the address that was checked (the name is kept for
 * TLS) — otherwise "my IMAP server" could be any port inside our network.
 */
async function imapClient(credentials) {
  const address = await assertPublicHost(credentials.imapHost, 'imapHost');
  return new ImapFlow({
    host: address,
    servername: tlsName(credentials.imapHost),
    port: Number(credentials.imapPort) || 993,
    // 993 is implicit TLS; 143 upgrades with STARTTLS. Getting this backwards
    // is the most common connection failure and produces a useless error.
    secure: Number(credentials.imapPort) !== 143,
    auth: { user: credentials.imapUser, pass: credentials.imapPassword },
    logger: false,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: CONNECT_TIMEOUT_MS * 3,
  });
}

async function transport(credentials) {
  const port = Number(credentials.smtpPort) || 587;
  const address = await assertPublicHost(credentials.smtpHost, 'smtpHost');

  return nodemailer.createTransport({
    host: address,
    tls: { servername: tlsName(credentials.smtpHost) },
    port,
    // 465 is implicit TLS; 587 and 25 start plain and upgrade.
    secure: port === 465,
    auth: { user: credentials.smtpUser, pass: credentials.smtpPassword },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: CONNECT_TIMEOUT_MS,
  });
}

/**
 * Turn a mail server's error into something a customer can act on.
 *
 * Mail servers give unusually specific errors — "Application-specific password
 * required", "Invalid credentials (Failure)" — and a customer setting up Gmail
 * needs to read exactly that. So the message is passed through, tagged with
 * which half failed, rather than replaced with a generic wrapper.
 */
function exposeMailError(which, cause) {
  const detail = cause?.response ?? cause?.message ?? String(cause);

  const error = new UpstreamError(which, cause);
  error.expose = true;
  error.message = `${which === 'imap' ? 'Reading' : 'Sending'} failed: ${detail}`;
  return error;
}

/**
 * The parts of a message this product cares about.
 *
 * Deliberately not the whole parsed object: it carries attachment buffers and
 * the full source, and keeping those alive across a batch of twenty-five
 * messages is how a poll runs a worker out of memory.
 */
function shape(parsed, uid) {
  return {
    uid,
    messageId: parsed.messageId ?? null,
    inReplyTo: parsed.inReplyTo ?? null,
    references: normaliseReferences(parsed.references),
    from: parsed.from?.value?.[0] ?? null,
    to: (parsed.to?.value ?? []).map((entry) => entry.address),
    subject: parsed.subject ?? '',
    date: parsed.date ?? new Date(),
    text: (parsed.text ?? '').trim(),
    /** Kept so loop protection can read them; see `email-loop-guard.js`. */
    headers: Object.fromEntries(parsed.headers ?? []),
    hasAttachments: (parsed.attachments ?? []).length > 0,
  };
}

/** `references` arrives as a string, an array, or not at all. */
function normaliseReferences(references) {
  if (!references) return [];
  return Array.isArray(references) ? references : [references];
}
