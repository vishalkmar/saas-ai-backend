import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { EMAIL_TEMPLATES, SUPPRESSIBLE_CATEGORIES, templateKeys } from '../../src/config/email-templates.js';
import { hashPassword } from '../../src/lib/crypto.js';
import {
  extractVariables,
  htmlToText,
  render,
  safeUrl,
  validateTemplate,
} from '../../src/lib/email-template.js';
import * as mailer from '../../src/lib/mailer.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { getTemplate, previewTemplate, saveTemplate } from '../../src/services/email-template.service.js';
import {
  isSuppressed,
  listSuppressions,
  runEmailRetries,
  sendTemplatedEmail,
  suppress,
  unsubscribeToken,
  unsuppress,
  verifyUnsubscribeToken,
} from '../../src/services/email.service.js';

/**
 * Phase 10, module 10.11 — the email system.
 *
 * Two areas get the most attention, because both are silent when wrong:
 * **escaping**, where a mistake puts markup from one customer into another
 * customer's inbox, and **suppression**, where a mistake either mails somebody
 * who asked us not to or withholds a password reset from somebody locked out.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let superAdmin;
let support;

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

const addr = (label) => `${label}-${Math.random().toString(36).slice(2, 8)}@mail.test`;

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('email test fixtures', async () => {
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `e-super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Su',
        lastName: 'Per',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });
    support = await prisma.adminStaff.create({
      data: {
        email: `e-support-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sup',
        lastName: 'Port',
        role: 'SUPPORT_AGENT',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('email test teardown', async () => {
    await prisma.emailLog.deleteMany({ where: { toEmail: { contains: '@mail.test' } } });
    await prisma.emailSuppression.deleteMany({ where: { email: { contains: '@mail.test' } } });
    await prisma.emailTemplate.deleteMany({ where: { key: { in: templateKeys() } } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [superAdmin?.id, support?.id].filter(Boolean) } },
    });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
  vi.restoreAllMocks();
});

// =============================================================================
//  The registry
// =============================================================================

describe('the template registry', () => {
  it('every template compiles', () => {
    for (const [key, definition] of Object.entries(EMAIL_TEMPLATES)) {
      const subject = validateTemplate(definition.subject);
      const body = validateTemplate(definition.body);
      expect(subject.valid, `${key} subject: ${subject.error}`).toBe(true);
      expect(body.valid, `${key} body: ${body.error}`).toBe(true);
    }
  });

  /**
   * The split decides who can opt out. Marking marketing as transactional is
   * exactly the abuse the categories exist to prevent, so it is asserted rather
   * than trusted.
   */
  it('only lifecycle and marketing are suppressible', () => {
    for (const [key, definition] of Object.entries(EMAIL_TEMPLATES)) {
      expect(['transactional', ...SUPPRESSIBLE_CATEGORIES], key).toContain(definition.category);
    }

    expect(EMAIL_TEMPLATES['account.password_reset'].category).toBe('transactional');
    expect(EMAIL_TEMPLATES['billing.receipt'].category).toBe('transactional');
    expect(EMAIL_TEMPLATES['subscription.win_back'].category).toBe('marketing');
    expect(EMAIL_TEMPLATES['subscription.renewal_reminder'].category).toBe('lifecycle');
  });

  it('every template is documented in docs/emails.md', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const doc = await fs.readFile(path.resolve(import.meta.dirname, '../../docs/emails.md'), 'utf8');

    const undocumented = templateKeys().filter((key) => !doc.includes(key));
    expect(
      undocumented,
      `These templates exist in code but are not in docs/emails.md: ${undocumented.join(', ')}`,
    ).toEqual([]);
  });
});

// =============================================================================
//  Rendering
// =============================================================================

describe('rendering', () => {
  /**
   * The whole reason for Handlebars rather than string replacement. A company
   * called `<script>` must not become a script tag in an inbox.
   */
  it('escapes a value that contains markup', () => {
    const html = render('<p>{{name}}</p>', { name: '<script>alert(1)</script>' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('renders a missing variable as empty rather than throwing', () => {
    expect(render('Hello {{missing}}!', {})).toBe('Hello !');
  });

  it('formats money, dates and plurals', () => {
    expect(render('{{money amountMinor "INR"}}', { amountMinor: 499_900 })).toContain('4,999.00');
    expect(render('{{plural n "day"}}', { n: 1 })).toBe('day');
    expect(render('{{plural n "day"}}', { n: 3 })).toBe('days');
    expect(render('{{date d}}', { d: new Date('2026-08-08T00:00:00Z') })).toMatch(/2026/);
  });

  it('cannot reach through the prototype', () => {
    // The classic Handlebars sandbox escape. `allowProtoPropertiesByDefault`
    // is off, so this resolves to nothing rather than to Object's constructor.
    expect(render('{{constructor.name}}', {})).toBe('');
  });

  it('finds the variables a template expects', () => {
    const vars = extractVariables('{{#if a}}{{b.c}}{{/if}} {{money d}}');
    expect(vars).toContain('a');
    expect(vars).toContain('b');
    expect(vars).toContain('d');
    expect(vars).not.toContain('money');
  });

  it('reports a syntax error instead of throwing at send time', () => {
    const result = validateTemplate('{{#if x}}unclosed');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('URLs in templates', () => {
  /**
   * The bug this exists for: Handlebars escapes `=` as `&#x3D;`, so a link with
   * a query string survived the HTML but arrived broken in the plain-text part
   * of every email.
   */
  it('keeps a query string intact in both html and text', async () => {
    const { renderTemplate } = await import('../../src/services/email.service.js');
    const t = EMAIL_TEMPLATES['account.password_reset'];

    const out = renderTemplate(
      { key: 'k', category: t.category, subject: t.subject, body: t.body },
      { firstName: 'Jo', resetUrl: 'https://app.test/reset?token=ABC123&x=1', expiryMinutes: 30 },
    );

    expect(/token=ABC123/.test(out.html)).toBe(true);
    expect(/token=ABC123/.test(out.text)).toBe(true);
    expect(out.html).not.toContain('&#x3D;');
  });

  it('blocks a javascript: or data: url', () => {
    expect(safeUrl('javascript:alert(1)')).toBe('#');
    expect(safeUrl('data:text/html,<script>')).toBe('#');
    expect(safeUrl('not a url')).toBe('#');
    expect(safeUrl('https://ok.test/p?a=1&b=2')).toBe('https://ok.test/p?a=1&b=2');
  });

  it('escapes a quote that would break out of the href attribute', () => {
    expect(safeUrl('https://a.test/"onmouseover="x')).not.toContain('"');
  });

  it('keeps link targets in the plain-text version', () => {
    const text = htmlToText('<a href="https://a.test/x?y=1">Click</a>');
    expect(text).toContain('https://a.test/x?y=1');
  });
});

// =============================================================================
//  Sending
// =============================================================================

describe('sending', () => {
  it('writes a log row and sends', async () => {
    const to = addr('send');
    const result = await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to,
      data: { invoiceNumber: 'INV-1', amountMinor: 100_000, currency: 'INR', paidAt: new Date() },
    });

    expect(result.status).toBe('SENT');
    expect(sentMailbox.some((m) => m.tag === 'billing.receipt')).toBe(true);

    const row = await runAsSystem('verify', () =>
      prisma.emailLog.findUnique({ where: { id: result.emailLogId } }),
    );
    expect(row.status).toBe('SENT');
    expect(row.category).toBe('transactional');
    expect(row.sentAt).toBeInstanceOf(Date);
  });

  it('sends nothing and says so when there is no recipient', async () => {
    const result = await sendTemplatedEmail({ templateKey: 'billing.receipt', to: null });
    expect(result.skipped).toBe('no_recipient');
    expect(sentMailbox).toHaveLength(0);
  });

  /**
   * A missing template must not break the business action that triggered it.
   * The activation still happened.
   */
  it('does not throw on an unknown template', async () => {
    const result = await sendTemplatedEmail({ templateKey: 'nope.missing', to: addr('x') });
    expect(result.skipped).toBe('unknown_template');
  });

  it('sends once for a given idempotency key, however many times it is called', async () => {
    const to = addr('idem');
    const key = `test-idem-${Math.random()}`;

    const first = await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to,
      idempotencyKey: key,
      data: { invoiceNumber: 'INV-2', amountMinor: 1, currency: 'INR' },
    });
    const second = await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to,
      idempotencyKey: key,
      data: { invoiceNumber: 'INV-2', amountMinor: 1, currency: 'INR' },
    });

    expect(second.skipped).toBe('duplicate');
    expect(second.emailLogId).toBe(first.emailLogId);
    expect(sentMailbox.filter((m) => m.tag === 'billing.receipt')).toHaveLength(1);
  });
});

// =============================================================================
//  Suppression (module 10.10)
// =============================================================================

describe('suppression', () => {
  it('stops a lifecycle email once unsubscribed', async () => {
    const to = addr('supp');
    await suppress({ email: to, category: 'lifecycle' });

    const result = await sendTemplatedEmail({
      templateKey: 'subscription.renewal_reminder',
      to,
      data: { planName: 'Growth', amountMinor: 1, currency: 'INR', daysUntil: 7 },
    });

    expect(result.status).toBe('SUPPRESSED');
    expect(sentMailbox).toHaveLength(0);

    const row = await runAsSystem('verify', () =>
      prisma.emailLog.findUnique({ where: { id: result.emailLogId } }),
    );
    // A suppressed message is still logged. "We have no record" is the worst
    // answer to "did you email me".
    expect(row.status).toBe('SUPPRESSED');
  });

  /**
   * The rule that matters most. Somebody who unsubscribed from everything must
   * still be able to reset their password and receive their invoice.
   */
  it('never suppresses a transactional email, even with `all` set', async () => {
    const to = addr('trans');
    await suppress({ email: to, category: 'all' });

    const result = await sendTemplatedEmail({
      templateKey: 'account.password_reset',
      to,
      data: { firstName: 'Jo', resetUrl: 'https://app.test/reset?token=x', expiryMinutes: 30 },
    });

    expect(result.status).toBe('SENT');
    expect(sentMailbox.some((m) => m.tag === 'account.password_reset')).toBe(true);
  });

  it('`all` covers every suppressible category', async () => {
    const to = addr('all');
    await suppress({ email: to, category: 'all' });

    expect(await isSuppressed(to, 'lifecycle')).not.toBeNull();
    expect(await isSuppressed(to, 'marketing')).not.toBeNull();
    expect(await isSuppressed(to, 'transactional')).toBeNull();
  });

  it('refuses to suppress a category nobody can opt out of', async () => {
    await expect(suppress({ email: addr('bad'), category: 'transactional' })).rejects.toThrow(
      /cannot be unsubscribed/i,
    );
  });

  it('is idempotent — clicking unsubscribe twice is normal', async () => {
    const to = addr('twice');
    await suppress({ email: to, category: 'marketing' });
    await suppress({ email: to, category: 'marketing' });

    expect(await listSuppressions(to)).toHaveLength(1);
  });

  it('can be undone', async () => {
    const to = addr('undo');
    await suppress({ email: to, category: 'lifecycle' });
    await unsuppress(to, 'lifecycle');
    expect(await isSuppressed(to, 'lifecycle')).toBeNull();
  });
});

describe('the unsubscribe link', () => {
  it('accepts a correctly signed token', async () => {
    const to = addr('unsub');
    const token = unsubscribeToken(to, 'lifecycle');

    await request(app)
      .get('/v1/emails/unsubscribe')
      .query({ email: to, category: 'lifecycle', token })
      .expect(200);

    expect(await isSuppressed(to, 'lifecycle')).not.toBeNull();
  });

  it('rejects a forged token, and does not confirm the address exists', async () => {
    const to = addr('forge');

    const response = await request(app)
      .get('/v1/emails/unsubscribe')
      .query({ email: to, category: 'lifecycle', token: 'x'.repeat(43) })
      .expect(400);

    // The same message as a malformed link — telling an attacker "right
    // address, wrong signature" confirms the address is on this platform.
    expect(response.text).toContain('not valid');
    expect(await isSuppressed(to, 'lifecycle')).toBeNull();
  });

  it('will not unsubscribe from transactional mail at all', async () => {
    const to = addr('no-trans');
    await request(app)
      .get('/v1/emails/unsubscribe')
      .query({ email: to, category: 'transactional', token: unsubscribeToken(to, 'transactional') })
      .expect(400);
  });

  it('verifies in constant time and only for the right pair', () => {
    const email = 'a@mail.test';
    expect(verifyUnsubscribeToken(email, 'lifecycle', unsubscribeToken(email, 'lifecycle'))).toBe(true);
    // A token for one category must not work for another.
    expect(verifyUnsubscribeToken(email, 'marketing', unsubscribeToken(email, 'lifecycle'))).toBe(false);
    expect(verifyUnsubscribeToken('b@mail.test', 'lifecycle', unsubscribeToken(email, 'lifecycle'))).toBe(
      false,
    );
  });

  it('puts an unsubscribe link in a lifecycle email and not in a transactional one', async () => {
    await sendTemplatedEmail({
      templateKey: 'subscription.renewal_reminder',
      to: addr('footer-life'),
      data: { planName: 'Growth', amountMinor: 1, currency: 'INR', daysUntil: 7 },
    });
    expect(sentMailbox.at(-1).html).toContain('unsubscribe');

    sentMailbox.length = 0;
    await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to: addr('footer-trans'),
      data: { invoiceNumber: 'INV-3', amountMinor: 1, currency: 'INR' },
    });
    // Offering to unsubscribe from a receipt is a promise that cannot be kept.
    expect(sentMailbox.at(-1).html).not.toContain('unsubscribe');
  });
});

// =============================================================================
//  Retry (module 10.09)
// =============================================================================

describe('the retry queue', () => {
  it('schedules a retry for a transient failure', async () => {
    vi.spyOn(mailer, 'sendMail').mockRejectedValueOnce(new Error('socket hang up'));

    const result = await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to: addr('retry'),
      data: { invoiceNumber: 'INV-4', amountMinor: 1, currency: 'INR' },
    });

    expect(result.status).toBe('FAILED');

    const row = await runAsSystem('verify', () =>
      prisma.emailLog.findUnique({ where: { id: result.emailLogId } }),
    );
    expect(row.nextRetryAt).toBeInstanceOf(Date);
    expect(row.attempt).toBe(1);
  });

  it('does not retry a permanent failure', async () => {
    vi.spyOn(mailer, 'sendMail').mockRejectedValueOnce(new Error('invalid recipient address'));

    const result = await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to: addr('perm'),
      data: { invoiceNumber: 'INV-5', amountMinor: 1, currency: 'INR' },
    });

    const row = await runAsSystem('verify', () =>
      prisma.emailLog.findUnique({ where: { id: result.emailLogId } }),
    );
    // Retrying a rejected address five times changes nothing except the log.
    expect(row.nextRetryAt).toBeNull();
  });

  it('the sweep re-sends what is due and clears the retry', async () => {
    vi.spyOn(mailer, 'sendMail').mockRejectedValueOnce(new Error('ETIMEDOUT'));

    const failed = await sendTemplatedEmail({
      templateKey: 'billing.receipt',
      to: addr('sweep'),
      data: { invoiceNumber: 'INV-6', amountMinor: 1, currency: 'INR' },
    });

    vi.restoreAllMocks();

    // Bring the backoff forward rather than waiting a minute.
    await runAsSystem('make it due', () =>
      prisma.emailLog.update({
        where: { id: failed.emailLogId },
        data: { nextRetryAt: new Date(Date.now() - 1000) },
      }),
    );

    const result = await runEmailRetries({});
    expect(result.sent).toBeGreaterThanOrEqual(1);

    const row = await runAsSystem('verify', () =>
      prisma.emailLog.findUnique({ where: { id: failed.emailLogId } }),
    );
    expect(row.status).toBe('SENT');
    expect(row.nextRetryAt).toBeNull();
    expect(row.attempt).toBe(2);
  });

  it('reports what it would do without sending', async () => {
    const result = await runEmailRetries({ dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(sentMailbox).toHaveLength(0);
  });
});

// =============================================================================
//  The template manager (module 10.03)
// =============================================================================

describe('the template manager', () => {
  const key = 'billing.receipt';

  /*
   * Start from the code default, with no stored versions.
   *
   * These tests assert on version *numbers*, which are only meaningful from a
   * known starting point. `email_templates` has no tenant, so a suite that was
   * interrupted leaves rows behind and the next run finds version 6 where it
   * expected 2 — a failure that has nothing to do with the code.
   */
  beforeAll(async () => {
    await runAsSystem('clear stored templates', () =>
      prisma.emailTemplate.deleteMany({ where: { key } }),
    );
  });

  it('lists every template with its source', async () => {
    const token = await login(support.email);
    const { body } = await request(app)
      .get('/v1/admin/emails/templates')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body.data.length).toBe(templateKeys().length);
    expect(body.data[0]).toHaveProperty('variables');
  });

  it('saves as a new version and keeps the old one', async () => {
    await saveTemplate(key, { subject: 'v1 subject', htmlBody: '<p>v1 {{invoiceNumber}}</p>' });
    await saveTemplate(key, { subject: 'v2 subject', htmlBody: '<p>v2 {{invoiceNumber}}</p>' });

    const detail = await getTemplate(key);
    expect(detail.version).toBe(2);
    expect(detail.subject).toBe('v2 subject');
    // The history is what makes a past send reconstructible.
    expect(detail.versions.length).toBeGreaterThanOrEqual(2);
    expect(detail.versions.filter((v) => v.isActive)).toHaveLength(1);
  });

  it('the saved version is what actually gets sent', async () => {
    await saveTemplate(key, {
      subject: 'Edited subject {{invoiceNumber}}',
      htmlBody: '<p>Edited body</p>',
    });

    sentMailbox.length = 0;
    await sendTemplatedEmail({
      templateKey: key,
      to: addr('edited'),
      data: { invoiceNumber: 'INV-9', amountMinor: 1, currency: 'INR' },
    });

    expect(sentMailbox.at(-1).subject).toBe('Edited subject INV-9');
    expect(sentMailbox.at(-1).html).toContain('Edited body');
  });

  it('refuses a template that does not compile', async () => {
    await expect(saveTemplate(key, { subject: 'x', htmlBody: '{{#if unclosed}}' })).rejects.toThrow(
      /does not compile/i,
    );
  });

  it('reverting goes back to the code default without deleting history', async () => {
    await saveTemplate(key, { subject: 'temporary', htmlBody: '<p>temporary</p>' });

    const token = await login(superAdmin.email);
    await request(app)
      .post(`/v1/admin/emails/templates/${key}/revert`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Rolling back a bad edit' })
      .expect(200);

    const detail = await getTemplate(key);
    expect(detail.source).toBe('code');
    expect(detail.subject).toBe(EMAIL_TEMPLATES[key].subject);
    expect(detail.versions.length).toBeGreaterThan(0);
  });

  it('previews with sample data, through the same renderer that sends', async () => {
    const preview = await previewTemplate('subscription.renewal_reminder');

    expect(preview.html).toContain('<!doctype html>');
    expect(preview.subject).not.toContain('{{');
    // Obvious placeholders, never a real customer.
    expect(preview.sampleData.tenantName).toBe('Acme Retail');
  });

  it('previews unsaved edits so the editor can check before committing', async () => {
    const preview = await previewTemplate(key, {
      draft: { subject: 'Draft {{invoiceNumber}}', htmlBody: '<p>Draft body</p>' },
    });

    expect(preview.subject).toContain('INV-2026-0042');
    expect(preview.html).toContain('Draft body');
  });

  it('will not let a Support agent edit a template', async () => {
    const token = await login(support.email);
    await request(app)
      .put(`/v1/admin/emails/templates/${key}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ subject: 'nope', htmlBody: '<p>nope</p>' })
      .expect(403);
  });
});

// =============================================================================
//  The log
// =============================================================================

describe('the email log', () => {
  it('is readable by Support — half of every "I never got it" call', async () => {
    const token = await login(support.email);
    const { body } = await request(app)
      .get('/v1/admin/emails/logs')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body).toHaveProperty('pagination');
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('reports health, including whether a provider is configured at all', async () => {
    const token = await login(support.email);
    const { body } = await request(app)
      .get('/v1/admin/emails/health')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body.data).toHaveProperty('failureRatePct');
    expect(body.data).toHaveProperty('providerConfigured');
  });

  it('requires an admin', async () => {
    await request(app).get('/v1/admin/emails/logs').expect(401);
  });
});
