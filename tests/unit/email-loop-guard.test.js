import { describe, expect, it } from 'vitest';

import {
  mayReplyTo,
  replySubject,
  stripQuotedReply,
  threadKeyOf,
  withinReplyLimits,
} from '../../src/lib/email-loop-guard.js';

/**
 * Deciding whether an email may be answered.
 *
 * ## Why this file is the most important one in Phase 23
 *
 * Two auto-responders that answer each other do not stop. Overnight that is
 * tens of thousands of messages, a mail provider rate-limiting the customer,
 * and their domain on a blocklist that takes weeks to come off. It is caused by
 * one missing header check, it cannot be undone, and the customer's own
 * reputation pays for it.
 *
 * The guard is pure, so every one of these cases is checked here rather than
 * hoped for against a live mailbox.
 */

const base = {
  from: 'alex@example.com',
  ourAddress: 'support@northwind.example',
  subject: 'Refund for order A-1024',
  headers: {},
};

const allowed = (overrides = {}) => mayReplyTo({ ...base, ...overrides }).allowed;
const verdict = (headers) => mayReplyTo({ ...base, headers });

// =============================================================================

describe('an ordinary message from a person', () => {
  it('is answered', () => {
    expect(allowed()).toBe(true);
  });

  it('is answered even with headers this does not know', () => {
    expect(allowed({ headers: { 'x-mailer': 'Apple Mail', 'return-path': '<alex@example.com>' } })).toBe(
      true,
    );
  });

  it('is answered when Auto-Submitted says a human sent it', () => {
    // RFC 3834's own "this is not automatic" value.
    expect(allowed({ headers: { 'auto-submitted': 'no' } })).toBe(true);
  });
});

describe('machines', () => {
  it('is not answered when the sender says it is automatic', () => {
    // The header invented for exactly this, and the one our own replies set.
    expect(verdict({ 'auto-submitted': 'auto-replied' })).toMatchObject({
      allowed: false,
      reason: 'auto_submitted',
    });
    expect(verdict({ 'auto-submitted': 'auto-generated' }).allowed).toBe(false);
    expect(verdict({ 'Auto-Submitted': 'AUTO-REPLIED' }).allowed).toBe(false);
  });

  it('is not answered when Precedence marks it as bulk', () => {
    // The convention that predates RFC 3834 and is still what most list
    // software sets.
    for (const value of ['bulk', 'list', 'junk', 'auto_reply']) {
      expect(verdict({ precedence: value })).toMatchObject({ allowed: false, reason: 'precedence' });
    }
  });

  it('honours an out-of-office suppression request', () => {
    expect(verdict({ 'x-auto-response-suppress': 'All' })).toMatchObject({
      allowed: false,
      reason: 'suppress_requested',
    });
    expect(verdict({ 'x-auto-response-suppress': 'DR, RN, NRN, OOF, AutoReply' }).allowed).toBe(false);
  });

  it('does not reply to a mailing list', () => {
    /*
     * A reply would go to everybody on the list — an agent's answer to somebody
     * else's question, in front of an audience, from a company that did not
     * mean to post.
     */
    expect(verdict({ 'list-id': '<announce.example.com>' })).toMatchObject({
      allowed: false,
      reason: 'mailing_list',
    });
    expect(verdict({ 'list-unsubscribe': '<mailto:x@y>' }).allowed).toBe(false);
    expect(verdict({ 'list-post': '<mailto:list@y>' }).allowed).toBe(false);
  });
});

describe('bounces', () => {
  it('does not reply to one', () => {
    // The empty return path exists precisely so a failed delivery cannot itself
    // bounce. Answering it sends mail to an address already known to be dead.
    expect(verdict({ 'return-path': '<>' })).toMatchObject({ allowed: false, reason: 'bounce' });
  });

  it('recognises one by its subject', () => {
    expect(
      mayReplyTo({ ...base, subject: 'Undeliverable: Refund for order A-1024' }),
    ).toMatchObject({ allowed: false, reason: 'bounce' });
    expect(
      mayReplyTo({ ...base, subject: 'Delivery Status Notification (Failure)' }).allowed,
    ).toBe(false);
  });

  it('recognises one by its failed-recipients header', () => {
    expect(verdict({ 'x-failed-recipients': 'nobody@example.com' }).allowed).toBe(false);
  });

  it('treats an absent return path as ordinary', () => {
    /*
     * The bug this prevents: reading "no header" as "empty return path" and
     * refusing every message. Mail read over IMAP routinely has no return path.
     */
    expect(allowed({ headers: {} })).toBe(true);
    expect(allowed({ headers: { 'return-path': '<alex@example.com>' } })).toBe(true);
  });
});

describe('addresses nobody reads', () => {
  it('does not reply to a robot', () => {
    for (const sender of [
      'no-reply@shop.example',
      'noreply@shop.example',
      'donotreply@shop.example',
      'MAILER-DAEMON@mail.example',
      'postmaster@mail.example',
      'bounces@list.example',
    ]) {
      expect(mayReplyTo({ ...base, from: sender })).toMatchObject({
        allowed: false,
        reason: 'unattended',
      });
    }
  });

  it('does not mistake a person for a robot', () => {
    // Matched on the whole local part, not as a substring — otherwise a company
    // whose name starts "noreply" never gets an answer.
    expect(allowed({ from: 'noreplyservices@agency.example' })).toBe(true);
    expect(allowed({ from: 'bouncers@club.example' })).toBe(true);
  });

  it('does not reply to itself', () => {
    /*
     * A customer's own forwarding rule looping mail back in. The fastest way to
     * a runaway thread, because every reply arrives instantly.
     */
    expect(mayReplyTo({ ...base, from: 'support@northwind.example' })).toMatchObject({
      allowed: false,
      reason: 'self',
    });
    expect(mayReplyTo({ ...base, from: 'SUPPORT@Northwind.Example' }).allowed).toBe(false);
  });

  it('does not reply to a message with no sender', () => {
    expect(mayReplyTo({ ...base, from: null }).allowed).toBe(false);
    expect(mayReplyTo({ ...base, from: 'not-an-address' }).allowed).toBe(false);
  });
});

describe('volume limits', () => {
  it('stops after a few replies to the same address', () => {
    /*
     * The second guard, for the badly behaved auto-responder that sets no
     * headers at all. Nothing legitimate needs more than a handful of replies
     * to one address in an hour.
     */
    expect(withinReplyLimits({ repliesToSender: 4, repliesFromMailbox: 10 }).allowed).toBe(true);
    expect(withinReplyLimits({ repliesToSender: 5, repliesFromMailbox: 10 })).toMatchObject({
      allowed: false,
      reason: 'sender_rate',
    });
  });

  it('stops the whole mailbox when something is badly wrong', () => {
    // A forwarding loop across many addresses, or a spam flood. No per-sender
    // limit would catch either.
    expect(withinReplyLimits({ repliesToSender: 0, repliesFromMailbox: 100 })).toMatchObject({
      allowed: false,
      reason: 'mailbox_rate',
    });
  });

  it('lets a customer set its own thresholds', () => {
    expect(
      withinReplyLimits({ repliesToSender: 8, repliesFromMailbox: 0, perSenderLimit: 10 }).allowed,
    ).toBe(true);
  });
});

describe('finding the thread', () => {
  it('uses the root of the References chain', () => {
    /*
     * Every reply carries the whole ancestry, and the first entry started it.
     * That root is stable for the life of the thread — `In-Reply-To` changes
     * with every reply and would split one thread into many conversations.
     */
    expect(
      threadKeyOf({
        messageId: '<c@mail>',
        inReplyTo: '<b@mail>',
        references: ['<a@mail>', '<b@mail>'],
      }),
    ).toBe('<a@mail>');
  });

  it('falls back to In-Reply-To, then to the message itself', () => {
    expect(threadKeyOf({ messageId: '<b@mail>', inReplyTo: '<a@mail>', references: [] })).toBe(
      '<a@mail>',
    );
    expect(threadKeyOf({ messageId: '<a@mail>', inReplyTo: null, references: [] })).toBe('<a@mail>');
    expect(threadKeyOf({ messageId: null, inReplyTo: null, references: [] })).toBeNull();
  });
});

describe('cutting off the quoted history', () => {
  it('keeps only what was newly written', () => {
    /*
     * A reply carries the whole previous conversation. Sending that to the
     * agent buries the question in a thousand tokens of what the agent itself
     * said last time — and retrieval then matches the quote.
     */
    const email = [
      'Thanks — but what about a damaged item?',
      '',
      'On Tue, 3 Sep 2026 at 14:32, Nina <nina@northwind.example> wrote:',
      '> Refunds are accepted within thirty days.',
      '> Let me know if that helps.',
    ].join('\n');

    expect(stripQuotedReply(email)).toBe('Thanks — but what about a damaged item?');
  });

  it('handles Outlook’s separator', () => {
    const email = [
      'Could you confirm the address?',
      '',
      '-----Original Message-----',
      'From: Nina',
      'Refunds are accepted within thirty days.',
    ].join('\n');

    expect(stripQuotedReply(email)).toBe('Could you confirm the address?');
  });

  it('cuts at a signature', () => {
    expect(stripQuotedReply('What is the deadline?\n-- \nAlex\nNorthwind')).toBe(
      'What is the deadline?',
    );
  });

  it('cuts at a run of quoted lines', () => {
    const email = 'And for damaged goods?\n\n> one\n> two\n> three\n> four';
    expect(stripQuotedReply(email)).toBe('And for damaged goods?');
  });

  it('leaves a message with no quoting alone', () => {
    const email = 'Hello,\n\nHow long do refunds take?\n\nThanks';
    expect(stripQuotedReply(email)).toBe(email);
  });

  it('returns the whole thing rather than nothing', () => {
    /*
     * When cutting leaves nothing — a "thanks" with no new content, or a client
     * this does not recognise — the original is safer than an empty question.
     */
    const onlyQuoted = 'On Tue, 3 Sep 2026 at 14:32, Nina <n@x> wrote:\n> Refunds take thirty days.';
    expect(stripQuotedReply(onlyQuoted)).toBe(onlyQuoted);
  });

  it('copes with Windows line endings', () => {
    expect(stripQuotedReply('New question?\r\n-- \r\nAlex')).toBe('New question?');
  });
});

describe('the reply subject', () => {
  it('adds one Re:, and only one', () => {
    // "Re: Re: Re:" is a reliable sign to a recipient that they are talking to
    // something badly built.
    expect(replySubject('Refund for A-1024')).toBe('Re: Refund for A-1024');
    expect(replySubject('Re: Refund for A-1024')).toBe('Re: Refund for A-1024');
    expect(replySubject('RE: Refund')).toBe('RE: Refund');
  });

  it('copes with no subject at all', () => {
    expect(replySubject('')).toBe('Re: (no subject)');
    expect(replySubject(null)).toBe('Re: (no subject)');
  });
});
