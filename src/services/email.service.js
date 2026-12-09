import { createHmac, timingSafeEqual } from 'node:crypto';

import { EMAIL_TEMPLATES, SUPPRESSIBLE_CATEGORIES } from '../config/email-templates.js';
import { env } from '../config/env.js';
import { htmlToText, layout, render } from '../lib/email-template.js';
import { createLogger } from '../lib/logger.js';
import { isMailConfigured, sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { maskEmail } from '../lib/pii.js';

const log = createLogger('email');

/**
 * The one path every email takes (modules 10.01, 10.08, 10.09, 10.10).
 *
 * Before Phase 10 six services each built their own HTML and called the mailer
 * directly. That meant six subtly different layouts, no record of what was
 * sent, no retry, and no way for anybody to opt out of anything.
 *
 * Now: **resolve the template → render → check suppression → log → send →
 * schedule a retry if it failed.** Every step is visible in `EmailLog`.
 *
 * ## The log row is written before the send, always
 *
 * A row exists whether the send succeeds, fails, or the process dies
 * mid-request. "We have no record of that email" is the worst possible answer
 * to a customer asking whether we sent one, and it is exactly what
 * logging-after-success produces for the cases that matter most.
 */

/** Failures worth trying again. Everything else is permanent. */
const RETRYABLE =
  /timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|502|503|504|429/i;

/**
 * Backoff between attempts, in minutes.
 *
 * Front-loaded because most transient provider failures clear in seconds, and
 * then spaced out because one that has not cleared in an hour is usually
 * configuration rather than weather. Five attempts over ~4 hours, then it stops
 * and stays FAILED for somebody to look at.
 */
const RETRY_SCHEDULE_MIN = [1, 5, 20, 60, 180];

// =============================================================================
//  Sending
// =============================================================================

/**
 * Send one templated email.
 *
 * @param {object} params
 * @param {string} params.templateKey  a key from config/email-templates.js
 * @param {string|string[]} params.to
 * @param {object} [params.data]       template variables
 * @param {string} [params.tenantId]
 * @param {string} [params.idempotencyKey]  set for anything that must not double-send
 * @param {string} [params.preheader]
 * @param {boolean} [params.force]     bypass suppression; transactional only
 * @returns {Promise<{status: string, emailLogId: string|null, skipped?: string}>}
 */
export async function sendTemplatedEmail({
  templateKey,
  to,
  data = {},
  tenantId = null,
  idempotencyKey = null,
  preheader,
  force = false,
}) {
  const recipient = Array.isArray(to) ? to[0] : to;

  if (!recipient) {
    log.warn({ templateKey }, 'No recipient — nothing sent');
    return { status: 'skipped', emailLogId: null, skipped: 'no_recipient' };
  }

  /*
   * Idempotency is checked first, before any work. A retried job or a
   * redelivered webhook must find the existing row rather than re-render and
   * re-send — and the unique index means two concurrent callers cannot both
   * win.
   */
  if (idempotencyKey) {
    const existing = await runAsSystem('check for an already-sent email', () =>
      prisma.emailLog.findUnique({ where: { idempotencyKey } }),
    );
    if (existing) {
      log.debug({ templateKey, idempotencyKey }, 'Already sent — skipping');
      return { status: existing.status, emailLogId: existing.id, skipped: 'duplicate' };
    }
  }

  const template = await resolveTemplate(templateKey);
  if (!template) {
    // Loud, and not thrown: a missing template must not break the business
    // action that triggered it. The activation still happened.
    log.error({ templateKey }, 'Unknown email template — nothing sent');
    return { status: 'skipped', emailLogId: null, skipped: 'unknown_template' };
  }

  const suppressed = await isSuppressed(recipient, template.category);
  if (suppressed && !(force && template.category === 'transactional')) {
    const row = await writeLog({
      templateKey,
      template,
      tenantId,
      recipient,
      subject: render(template.subject, data),
      status: 'SUPPRESSED',
      idempotencyKey,
      meta: { reason: suppressed.reason },
    });
    log.info({ templateKey, category: template.category }, 'Suppressed — recipient opted out');
    return { status: 'SUPPRESSED', emailLogId: row.id, skipped: 'suppressed' };
  }

  const rendered = renderTemplate(template, { ...data, recipient }, { preheader });

  const row = await writeLog({
    templateKey,
    template,
    tenantId,
    recipient,
    subject: rendered.subject,
    status: 'QUEUED',
    idempotencyKey,
  });

  return deliver(row, rendered);
}

/**
 * Push one logged email at the provider and record what happened.
 *
 * Split out from `sendTemplatedEmail` because the retry sweep re-enters here
 * with an existing row — the rendering and suppression decisions were already
 * made and must not be made again with today's data.
 */
async function deliver(row, rendered) {
  const attempt = row.attempt + 1;

  try {
    /*
     * `sendMail` decides what "sending" means here, and it must stay that way.
     *
     * An earlier version checked `isMailConfigured()` first and returned early
     * when it was false. That looked equivalent and was not: the mailer's own
     * test branch — which records the message in `sentMailbox` instead of
     * calling the network — sits *before* its configuration check. Short-
     * circuiting ahead of it meant no email in the whole test suite ever
     * reached the mailbox, and every test that read one broke at once.
     *
     * One module owns the question. This one asks it.
     */
    const result = await sendMail({
      to: row.toEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      tag: row.templateKey,
    });

    if (result.skipped) {
      await runAsSystem('record an unsent email', () =>
        prisma.emailLog.update({
          where: { id: row.id },
          data: {
            status: 'FAILED',
            attempt,
            lastAttemptAt: new Date(),
            error: 'BREVO_API_KEY is not set',
            // Not scheduled for retry: this is configuration, and trying five
            // more times changes nothing except the log.
            nextRetryAt: null,
          },
        }),
      );
      return { status: 'FAILED', emailLogId: row.id, skipped: 'not_configured' };
    }

    await runAsSystem('record a sent email', () =>
      prisma.emailLog.update({
        where: { id: row.id },
        data: {
          status: 'SENT',
          attempt,
          sentAt: new Date(),
          lastAttemptAt: new Date(),
          providerMessageId: result.messageId,
          error: null,
          nextRetryAt: null,
        },
      }),
    );

    log.info({ templateKey: row.templateKey, attempt }, 'Email sent');
    return { status: 'SENT', emailLogId: row.id };
  } catch (error) {
    return recordFailure(row, attempt, error);
  }
}

async function recordFailure(row, attempt, error) {
  const message = error?.message ?? String(error);
  const retryable = RETRYABLE.test(message) || RETRYABLE.test(error?.cause?.message ?? '');
  const nextDelay = RETRY_SCHEDULE_MIN[attempt - 1];

  const willRetry = retryable && nextDelay !== undefined;

  await runAsSystem('record a failed email', () =>
    prisma.emailLog.update({
      where: { id: row.id },
      data: {
        status: 'FAILED',
        attempt,
        lastAttemptAt: new Date(),
        error: message.slice(0, 500),
        nextRetryAt: willRetry ? new Date(Date.now() + nextDelay * 60_000) : null,
      },
    }),
  );

  log[willRetry ? 'warn' : 'error'](
    { templateKey: row.templateKey, attempt, retryable, err: error },
    willRetry ? `Email failed — retrying in ${nextDelay}m` : 'Email failed permanently',
  );

  return { status: 'FAILED', emailLogId: row.id, willRetry };
}

function writeLog({ templateKey, template, tenantId, recipient, subject, status, idempotencyKey, meta }) {
  return runAsSystem('write an email log row', () =>
    prisma.emailLog.create({
      data: {
        tenantId,
        templateKey,
        templateVersion: template.version ?? null,
        category: template.category,
        toEmail: recipient,
        subject,
        status,
        idempotencyKey,
        meta,
      },
    }),
  );
}

// =============================================================================
//  Templates
// =============================================================================

/**
 * The database row if there is one, the code default otherwise.
 *
 * Falling back to code is what makes the system safe to operate: a template
 * somebody archived on the admin screen must not stop a password reset, and a
 * template added in a release must not need a manual insert per environment.
 *
 * @param {string} key
 */
export async function resolveTemplate(key) {
  const fallback = EMAIL_TEMPLATES[key];

  const row = await runAsSystem('load an email template', () =>
    prisma.emailTemplate.findFirst({
      where: { key, isActive: true },
      orderBy: { version: 'desc' },
    }),
  );

  if (row) {
    return {
      key,
      version: row.version,
      // Category comes from the **code registry**, not the row. It decides
      // whether a recipient may opt out, and that is a product decision rather
      // than something an admin should be able to change by editing a template
      // — reclassifying marketing as transactional is exactly the abuse the
      // categories exist to prevent.
      category: fallback?.category ?? row.category,
      subject: row.subject,
      body: row.htmlBody,
      textBody: row.textBody,
      source: 'database',
    };
  }

  if (!fallback) return null;

  return {
    key,
    version: null,
    category: fallback.category,
    subject: fallback.subject,
    body: fallback.body,
    textBody: null,
    source: 'code',
  };
}

/**
 * Render a resolved template into a subject, HTML and text.
 *
 * Exported because the Template Manager previews with it — a preview that goes
 * through a different code path is a preview that can be wrong.
 */
export function renderTemplate(template, data = {}, { preheader, footer } = {}) {
  const subject = render(template.subject, data);
  const body = render(template.body, data);

  const html = layout({
    body,
    preheader: preheader ?? subject,
    footer: footer ?? footerFor(template, data),
    brandName: data.brandName ?? 'AI Agent Platform',
  });

  return {
    subject,
    html,
    text: template.textBody ? render(template.textBody, data) : htmlToText(html),
  };
}

/**
 * The footer, which is where the unsubscribe link lives.
 *
 * Only suppressible categories get one. Offering to unsubscribe from a password
 * reset is a promise that cannot be kept.
 */
function footerFor(template, data) {
  if (!SUPPRESSIBLE_CATEGORIES.includes(template.category)) {
    return 'This is a service message about your account, sent because it affects how the platform works for you.';
  }

  const recipient = data.recipient;
  if (!recipient) return '';

  const url = unsubscribeUrl(recipient, template.category);
  return `You are receiving this because you use the AI Agent Platform.<br>
<a href="${url}" style="color:#6b7280">Unsubscribe from ${escapeAttrText(template.category)} emails</a>`;
}

// =============================================================================
//  Suppression (module 10.10)
// =============================================================================

/**
 * Has this address opted out of this category?
 *
 * A `transactional` message is never suppressed, whatever is in the table —
 * checked here rather than at the call site so no future caller can get it
 * wrong. Someone who unsubscribed from everything still gets their invoice.
 *
 * @returns {Promise<{reason: string}|null>}
 */
export async function isSuppressed(email, category) {
  if (!SUPPRESSIBLE_CATEGORIES.includes(category)) return null;

  const row = await runAsSystem('check an email suppression', () =>
    prisma.emailSuppression.findFirst({
      where: { email, category: { in: [category, 'all'] } },
    }),
  );

  return row ? { reason: row.reason } : null;
}

/**
 * @param {object} params
 * @param {string} params.email
 * @param {string} params.category  a suppressible category, or 'all'
 * @param {string} [params.reason]
 * @param {string} [params.source]
 */
export async function suppress({ email, category, reason = 'unsubscribed', source = 'recipient', note }) {
  if (category !== 'all' && !SUPPRESSIBLE_CATEGORIES.includes(category)) {
    throw new Error(`"${category}" cannot be unsubscribed from.`);
  }

  const row = await runAsSystem('record an unsubscribe', () =>
    prisma.emailSuppression.upsert({
      where: { email_category: { email, category } },
      create: { email, category, reason, source, note },
      // Idempotent: clicking an unsubscribe link twice is normal and must not
      // 500 on a unique-constraint violation.
      update: { reason, source, note },
    }),
  );

  log.info({ email: maskEmail(email), category, reason, source }, 'Email suppressed');
  return row;
}

export async function unsuppress(email, category) {
  await runAsSystem('remove an email suppression', () =>
    prisma.emailSuppression.deleteMany({ where: { email, category } }),
  );
  log.info({ email: maskEmail(email), category }, 'Email suppression removed');
}

export function listSuppressions(email) {
  return runAsSystem('list suppressions for an address', () =>
    prisma.emailSuppression.findMany({ where: { email }, orderBy: { createdAt: 'desc' } }),
  );
}

// -----------------------------------------------------------------------------
// Unsubscribe tokens
// -----------------------------------------------------------------------------

/**
 * A signed unsubscribe link, with no stored token.
 *
 * The alternative — a row per link — means storage that grows forever, a
 * lookup on a page that must work when logged out, and a token that expires
 * exactly when somebody digs the email out of their archive. An HMAC over
 * `email:category` is stateless, cannot be forged without the secret, and
 * cannot be enumerated: guessing a valid token means guessing the address too.
 *
 * It deliberately does **not** expire. An unsubscribe link that has stopped
 * working is a complaint.
 */
export function unsubscribeToken(email, category) {
  return createHmac('sha256', env.JWT_ACCESS_SECRET)
    .update(`unsubscribe:${email.toLowerCase()}:${category}`)
    .digest('base64url');
}

export function unsubscribeUrl(email, category) {
  const token = unsubscribeToken(email, category);
  const params = new URLSearchParams({ email, category, token });
  return `${env.API_PUBLIC_URL}/v1/emails/unsubscribe?${params}`;
}

/** Constant-time, so a wrong token cannot be refined byte by byte. */
export function verifyUnsubscribeToken(email, category, token) {
  const expected = Buffer.from(unsubscribeToken(email, category));
  const given = Buffer.from(String(token ?? ''));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// =============================================================================
//  The retry sweep (module 10.09)
// =============================================================================

/**
 * Send again anything whose backoff has elapsed.
 *
 * Re-renders from the **logged subject** rather than the template: the reason
 * this failed was the provider, and re-rendering with today's data could send
 * a different message than the one that was queued.
 */
export async function runEmailRetries({ now = new Date(), limit = 100, dryRun = false } = {}) {
  const due = await runAsSystem('find emails due for retry', () =>
    prisma.emailLog.findMany({
      where: { status: 'FAILED', nextRetryAt: { not: null, lte: now } },
      orderBy: { nextRetryAt: 'asc' },
      take: limit,
    }),
  );

  if (dryRun) {
    return { dryRun: true, wouldRetry: due.length, templates: due.map((e) => e.templateKey) };
  }

  let sent = 0;
  let failed = 0;

  for (const row of due) {
    const template = await resolveTemplate(row.templateKey);
    if (!template) {
      await runAsSystem('give up on an unknown template', () =>
        prisma.emailLog.update({
          where: { id: row.id },
          data: { nextRetryAt: null, error: 'Template no longer exists' },
        }),
      );
      continue;
    }

    const rendered = renderTemplate(
      template,
      { ...(row.meta ?? {}), recipient: row.toEmail },
      { preheader: row.subject },
    );

    // The subject that was logged is the subject that gets sent — the reader
    // may already have seen it in a bounce or a preview.
    const result = await deliver(row, { ...rendered, subject: row.subject });
    if (result.status === 'SENT') sent += 1;
    else failed += 1;
  }

  if (due.length > 0) log.info({ due: due.length, sent, failed }, 'Email retry sweep finished');
  return { attempted: due.length, sent, failed };
}

// =============================================================================
//  Reading the log
// =============================================================================

export async function listEmailLogs(query) {
  /** @type {import('@prisma/client').Prisma.EmailLogWhereInput} */
  const where = {};
  if (query.tenantId) where.tenantId = query.tenantId;
  if (query.status) where.status = query.status;
  if (query.templateKey) where.templateKey = query.templateKey;
  if (query.category) where.category = query.category;
  if (query.q) {
    where.OR = [
      { toEmail: { contains: query.q, mode: 'insensitive' } },
      { subject: { contains: query.q, mode: 'insensitive' } },
    ];
  }

  const [total, data] = await runAsSystem('email logs span tenants', () =>
    Promise.all([
      prisma.emailLog.count({ where }),
      prisma.emailLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: { tenant: { select: { name: true, slug: true } } },
      }),
    ]),
  );

  return {
    data,
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    },
  };
}

/** Counts by status, for the admin overview. */
export async function getEmailHealth({ sinceDays = 7 } = {}) {
  const since = new Date(Date.now() - sinceDays * 86_400_000);

  const [byStatus, pendingRetries] = await Promise.all([
    runAsSystem('count emails by status', () =>
      prisma.emailLog.groupBy({
        by: ['status'],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
      }),
    ),
    runAsSystem('count emails awaiting retry', () =>
      prisma.emailLog.count({ where: { status: 'FAILED', nextRetryAt: { not: null } } }),
    ),
  ]);

  const counts = Object.fromEntries(byStatus.map((r) => [r.status, r._count._all]));
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const failed = counts.FAILED ?? 0;

  return {
    sinceDays,
    counts: { QUEUED: 0, SENT: 0, DELIVERED: 0, OPENED: 0, BOUNCED: 0, FAILED: 0, SUPPRESSED: 0, ...counts },
    total,
    failureRatePct: total > 0 ? Math.round((failed / total) * 10_000) / 100 : 0,
    pendingRetries,
    providerConfigured: isMailConfigured(),
  };
}

function escapeAttrText(value) {
  return String(value ?? '').replace(/[<>"']/g, '');
}

export { RETRY_SCHEDULE_MIN };
