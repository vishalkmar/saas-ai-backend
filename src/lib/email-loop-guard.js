/**
 * Deciding whether a message may be answered at all (module 23.05).
 *
 * ## Why this is its own file, and pure
 *
 * Two auto-responders that answer each other do not stop. Overnight that is
 * tens of thousands of messages, a customer's mail server rate-limiting them,
 * and their domain landing on a blocklist that takes weeks to get off. It is
 * the single most damaging thing an email connector can do, and it is caused by
 * one missing header check.
 *
 * So the whole decision is a pure function over headers and an address. It can
 * be read in one sitting, tested exhaustively without a mailbox, and it has no
 * way to be accidentally skipped by a code path that forgot to await something.
 *
 * ## The rules, and what each one is for
 *
 * | Signal | Why |
 * | --- | --- |
 * | `Auto-Submitted` other than `no` | RFC 3834. The sender says it is a machine. |
 * | `Precedence: bulk\|list\|junk` | The convention that predates RFC 3834 and is still what most mailing list software sets. |
 * | `X-Auto-Response-Suppress` | Microsoft's. Out-of-office replies carry it. |
 * | `List-Id` / `List-Unsubscribe` | A mailing list. Replying puts an agent's answer in front of everybody on it. |
 * | Empty `Return-Path` | A bounce. Replying to one is how a loop starts with a *dead* address. |
 * | `MAILER-DAEMON`, `postmaster`, `no-reply` | Nobody is reading it. |
 * | The sender is us | The mailbox is talking to itself. |
 *
 * A message that fails any of these is *recorded* and not answered, so somebody
 * can see why their enquiry got no reply.
 */

/**
 * Local parts that never belong to a person.
 *
 * Matched on the whole local part, not as a substring — `noreply@` is a robot
 * and `noreplyservices@` is a company whose name unfortunately starts that way.
 */
const UNATTENDED = new Set([
  'mailer-daemon',
  'postmaster',
  'no-reply',
  'noreply',
  'donotreply',
  'do-not-reply',
  'bounce',
  'bounces',
  'notifications',
  'notification',
  'automailer',
  'auto-reply',
  'autoreply',
]);

/**
 * @typedef {object} Verdict
 * @property {boolean} allowed
 * @property {string|null} reason   a key, for counting
 * @property {string|null} detail   a sentence, for a person reading the log
 */

const ALLOWED = { allowed: true, reason: null, detail: null };

const block = (reason, detail) => ({ allowed: false, reason, detail });

/**
 * May this message be answered?
 *
 * @param {object} params
 * @param {object} params.headers      lower-cased keys, as `mailbox.js` provides
 * @param {string|null} params.from    the sender's address
 * @param {string} params.ourAddress   the mailbox we are answering as
 * @param {string} [params.subject]
 * @returns {Verdict}
 */
export function mayReplyTo({ headers = {}, from, ourAddress, subject = '' }) {
  const header = (name) => String(readHeader(headers, name) ?? '').toLowerCase().trim();

  /*
   * RFC 3834: anything but `no` means a machine sent it. Checked first because
   * it is the header specifically invented to stop this exact failure, and it
   * is the one our own replies set.
   */
  const autoSubmitted = header('auto-submitted');
  if (autoSubmitted && autoSubmitted !== 'no') {
    return block('auto_submitted', `Auto-Submitted: ${autoSubmitted}`);
  }

  const precedence = header('precedence');
  if (['bulk', 'list', 'junk', 'auto_reply'].includes(precedence)) {
    return block('precedence', `Precedence: ${precedence}`);
  }

  const suppress = header('x-auto-response-suppress');
  if (suppress && /all|autoreply|oof/.test(suppress)) {
    return block('suppress_requested', `X-Auto-Response-Suppress: ${suppress}`);
  }

  if (header('list-id') || header('list-unsubscribe') || header('list-post')) {
    // Replying puts the agent's answer in front of everybody on the list.
    return block('mailing_list', 'The message came from a mailing list.');
  }

  /*
   * An empty return path is the standard marker for a bounce — deliberately
   * empty so that a failure to deliver it cannot itself bounce. Answering one
   * sends mail to an address already known to be dead.
   */
  // Only the literal `<>`. An *absent* return path is ordinary for mail read
  // over IMAP, and treating that as a bounce would block every message.
  if (header('return-path') === '<>') {
    return block('bounce', 'The message is a bounce notification.');
  }

  if (header('x-failed-recipients') || /^(undeliverable|delivery status notification|mail delivery)/i.test(subject)) {
    return block('bounce', 'The message looks like a delivery failure.');
  }

  const sender = String(from ?? '').toLowerCase().trim();
  if (!sender || !sender.includes('@')) {
    return block('no_sender', 'The message has no usable sender address.');
  }

  /*
   * The mailbox answering itself. Happens when a customer's own forwarding rule
   * loops mail back in, and it is the fastest way to a runaway thread because
   * every reply arrives instantly.
   */
  if (sender === String(ourAddress ?? '').toLowerCase().trim()) {
    return block('self', 'The message came from the mailbox itself.');
  }

  const localPart = sender.split('@')[0];
  if (UNATTENDED.has(localPart)) {
    return block('unattended', `Nobody reads ${sender}.`);
  }

  return ALLOWED;
}

/**
 * A second guard, on volume rather than headers.
 *
 * The header checks catch every *well-behaved* auto-responder. This catches the
 * badly behaved one — a system that sets no headers at all and answers
 * everything. Nothing legitimate needs more than a handful of replies to the
 * same address in an hour.
 *
 * @param {object} params
 * @param {number} params.repliesToSender   in the window
 * @param {number} params.repliesFromMailbox
 * @param {number} [params.perSenderLimit]
 * @param {number} [params.perMailboxLimit]
 * @returns {Verdict}
 */
export function withinReplyLimits({
  repliesToSender,
  repliesFromMailbox,
  perSenderLimit = 5,
  perMailboxLimit = 100,
}) {
  if (repliesToSender >= perSenderLimit) {
    return block(
      'sender_rate',
      `Already replied ${repliesToSender} times to this address in the last hour.`,
    );
  }

  if (repliesFromMailbox >= perMailboxLimit) {
    /*
     * The circuit breaker. If this trips, something is wrong that no per-sender
     * limit would catch — a forwarding loop across many addresses, or a mailbox
     * receiving a spam flood. Stopping and shouting beats sending.
     */
    return block(
      'mailbox_rate',
      `This mailbox has sent ${repliesFromMailbox} replies in the last hour.`,
    );
  }

  return ALLOWED;
}

/**
 * Which thread a message belongs to (module 23.04).
 *
 * Threading in email is a chain: every reply carries the whole ancestry in
 * `References`, and the **first** entry is the message that started it. That
 * root is stable for the life of the thread, which is what makes it usable as a
 * conversation key — `In-Reply-To` alone changes with every reply and would
 * split one thread into many.
 *
 * A message with neither is the start of its own thread.
 *
 * @param {object} message  as `mailbox.js` shapes it
 * @returns {string|null}
 */
export function threadKeyOf(message) {
  const [root] = message.references ?? [];
  return root ?? message.inReplyTo ?? message.messageId ?? null;
}

/**
 * Strip the quoted history off a reply.
 *
 * A reply carries the entire previous conversation underneath it. Sending all
 * of that to the agent buries the actual question in a thousand tokens of what
 * the agent itself said last time — and retrieval then matches the quoted text
 * rather than the new sentence.
 *
 * Conservative on purpose: it cuts at the markers mail clients actually
 * produce, and if none is found the text is returned whole. Truncating at a
 * guess would lose real questions.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripQuotedReply(text) {
  const body = String(text ?? '').replace(/\r\n/g, '\n');

  const markers = [
    // "On Tue, 3 Sep 2026 at 14:32, Nina <nina@…> wrote:" — Gmail, Apple Mail.
    /\n\s*On .{10,120}\s+wrote:\s*\n/,
    // Outlook's separator, in a few languages' worth of dashes.
    /\n\s*-{4,}\s*Original Message\s*-{4,}\s*\n/i,
    /\n\s*_{10,}\s*\n/,
    // The signature convention, which is also where quoting usually starts.
    /\n-- \n/,
    // A run of quoted lines that never comes back.
    /\n(?:>.*\n){3,}/,
  ];

  let cut = body.length;
  for (const marker of markers) {
    const match = marker.exec(body);
    if (match && match.index < cut) cut = match.index;
  }

  const trimmed = body.slice(0, cut).trim();

  /*
   * If cutting left nothing, the whole message was quoted history — a "thanks"
   * with no new content, or a client this does not recognise. Returning the
   * original is safer than returning an empty question.
   */
  return trimmed || body.trim();
}

/**
 * The subject line to reply with.
 *
 * One `Re:`, never `Re: Re: Re:` — which is what happens when a thread crosses
 * a system that prepends without checking, and it is a reliable sign to a
 * recipient that they are talking to something badly built.
 */
export function replySubject(subject) {
  const clean = String(subject ?? '').trim() || '(no subject)';
  return /^re:\s/i.test(clean) ? clean : `Re: ${clean}`;
}

/** Header lookup that does not care how the server capitalised it. */
function readHeader(headers, name) {
  if (name in headers) return headers[name];

  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }

  return undefined;
}
