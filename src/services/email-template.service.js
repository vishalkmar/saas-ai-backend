import { EMAIL_TEMPLATES, isKnownTemplate } from '../config/email-templates.js';
import { clearTemplateCache, extractVariables, validateTemplate } from '../lib/email-template.js';
import { InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { renderTemplate, resolveTemplate } from './email.service.js';

const log = createLogger('email-template');

/**
 * Managing the templates admins edit (module 10.03).
 *
 * ## Versioning: a new row, never an edit in place
 *
 * Saving a template creates **version N+1** and deactivates N. The old row is
 * kept, and `EmailLog.templateVersion` records which one each message was sent
 * with — so "what exactly did we send that customer in March" has an answer
 * after somebody has since rewritten the template.
 *
 * This is the same rule as plan pricing in Phase 5, for the same reason: the
 * artefact somebody received must stay reconstructible.
 *
 * ## A broken template is rejected at save
 *
 * `validateTemplate` compiles it. A template with an unclosed `{{#if}}` fails
 * here, in front of the person who wrote it, instead of at 3am inside the
 * dunning sweep.
 */

/** Every template that exists — the code registry, overlaid with edits. */
export async function listTemplates() {
  const rows = await runAsSystem('list email templates', () =>
    prisma.emailTemplate.findMany({ orderBy: [{ key: 'asc' }, { version: 'desc' }] }),
  );

  /** @type {Map<string, object>} */
  const active = new Map();
  const history = new Map();

  for (const row of rows) {
    if (row.isActive && !active.has(row.key)) active.set(row.key, row);
    history.set(row.key, (history.get(row.key) ?? 0) + 1);
  }

  return Object.entries(EMAIL_TEMPLATES)
    .map(([key, definition]) => {
      const row = active.get(key);
      return {
        key,
        name: definition.name,
        description: definition.description,
        category: definition.category,
        subject: row?.subject ?? definition.subject,
        version: row?.version ?? null,
        // Which one is actually in use, so an admin can tell at a glance
        // whether a template has been customised.
        source: row ? 'database' : 'code',
        versionCount: history.get(key) ?? 0,
        updatedAt: row?.updatedAt ?? null,
        variables: extractVariables(row?.htmlBody ?? definition.body),
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** One template, with its full body and its version history. */
export async function getTemplate(key) {
  if (!isKnownTemplate(key)) throw new NotFoundError('Email template');

  const definition = EMAIL_TEMPLATES[key];
  const versions = await runAsSystem('load template versions', () =>
    prisma.emailTemplate.findMany({ where: { key }, orderBy: { version: 'desc' } }),
  );

  const active = versions.find((v) => v.isActive) ?? null;
  const body = active?.htmlBody ?? definition.body;

  return {
    key,
    name: definition.name,
    description: definition.description,
    category: definition.category,
    subject: active?.subject ?? definition.subject,
    htmlBody: body,
    textBody: active?.textBody ?? null,
    version: active?.version ?? null,
    source: active ? 'database' : 'code',
    variables: extractVariables(body),
    // The code default, so the editor can offer "revert" and show a diff
    // against what shipped.
    defaults: { subject: definition.subject, htmlBody: definition.body },
    versions: versions.map((v) => ({
      id: v.id,
      version: v.version,
      subject: v.subject,
      isActive: v.isActive,
      updatedById: v.updatedById,
      createdAt: v.createdAt,
    })),
  };
}

/**
 * Save an edit as a new version.
 *
 * @param {string} key
 * @param {{subject: string, htmlBody: string, textBody?: string|null}} payload
 */
export async function saveTemplate(key, payload) {
  if (!isKnownTemplate(key)) {
    throw new NotFoundError('Email template');
  }

  // Compile both before touching anything. A template that throws at render
  // time is one that silently stops a business email.
  for (const [field, source] of [
    ['subject', payload.subject],
    ['htmlBody', payload.htmlBody],
    ['textBody', payload.textBody],
  ]) {
    if (!source) continue;
    const result = validateTemplate(source);
    if (!result.valid) {
      // `ValidationError(details, message)` — details first. Passing them the
      // other way round produced an error whose message read "[object Object]".
      throw new ValidationError(
        { field, error: result.error },
        `The ${field} template does not compile: ${result.error}`,
      );
    }
  }

  const saved = await runAsSystem('save an email template version', () =>
    prisma.$transaction(async (tx) => {
      const latest = await tx.emailTemplate.findFirst({
        where: { key },
        orderBy: { version: 'desc' },
      });

      // Deactivate whatever is live. Done inside the transaction so there is
      // never a moment with two active versions of one key.
      await tx.emailTemplate.updateMany({ where: { key, isActive: true }, data: { isActive: false } });

      return tx.emailTemplate.create({
        data: {
          key,
          version: (latest?.version ?? 0) + 1,
          name: EMAIL_TEMPLATES[key].name,
          category: EMAIL_TEMPLATES[key].category,
          subject: payload.subject,
          htmlBody: payload.htmlBody,
          textBody: payload.textBody ?? null,
          variables: extractVariables(payload.htmlBody),
          isActive: true,
          updatedById: getContext()?.actorId ?? null,
        },
      });
    }),
  );

  // The render cache is keyed on source, so a stale entry cannot be served —
  // but clearing keeps memory honest when a template is edited repeatedly.
  clearTemplateCache();

  await recordAudit({
    action: 'email_template.updated',
    entityType: 'EmailTemplate',
    entityId: saved.id,
    after: { key, version: saved.version, subject: saved.subject },
  });

  log.info({ key, version: saved.version }, 'Email template saved');
  return saved;
}

/**
 * Go back to the version that shipped with the code.
 *
 * Deactivates every stored version rather than deleting them: the history is
 * what makes a past send reconstructible, and "revert" is not "erase".
 */
export async function revertTemplate(key, reason) {
  if (!isKnownTemplate(key)) throw new NotFoundError('Email template');

  const { count } = await runAsSystem('revert an email template', () =>
    prisma.emailTemplate.updateMany({ where: { key, isActive: true }, data: { isActive: false } }),
  );

  if (count === 0) {
    throw new InvalidStateError('That template is already the default.');
  }

  clearTemplateCache();

  await recordAudit({
    action: 'email_template.reverted',
    entityType: 'EmailTemplate',
    entityId: key,
    after: { key, revertedTo: 'code default' },
    reason,
  });

  log.info({ key }, 'Email template reverted to the code default');
  return getTemplate(key);
}

/**
 * Render a template with sample data, without sending it.
 *
 * Goes through **the same `renderTemplate`** the sender uses. A preview built
 * by a separate code path is a preview that can lie, and the whole point of a
 * preview is to be believed.
 *
 * @param {string} key
 * @param {object} [data]     overrides for the sample data
 * @param {object} [draft]    unsaved subject/body, so the editor can preview
 */
export async function previewTemplate(key, { data = {}, draft } = {}) {
  const template = draft
    ? {
        key,
        category: EMAIL_TEMPLATES[key]?.category ?? 'transactional',
        subject: draft.subject,
        body: draft.htmlBody,
        textBody: draft.textBody ?? null,
      }
    : await resolveTemplate(key);

  if (!template) throw new NotFoundError('Email template');

  const sample = { ...sampleData(key), ...data };
  const rendered = renderTemplate(template, sample);

  return {
    key,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    sampleData: sample,
    variables: extractVariables(template.body),
  };
}

/**
 * Plausible values for a preview.
 *
 * Deliberately obvious placeholders — `Acme Retail`, `₹4,999` — rather than
 * real customer data. A preview screen that pulls a live customer is one that
 * shows their name and what they pay to anyone who can open it.
 */
export function sampleData(key) {
  const base = {
    recipient: 'owner@acmeretail.example',
    firstName: 'Priya',
    tenantName: 'Acme Retail',
    companyName: 'Acme Retail',
    planName: 'Growth',
    brandName: 'AI Agent Platform',
    amountMinor: 499_900,
    currency: 'INR',
    period: 'month',
    appUrl: 'https://app.example.com/app',
    billingUrl: 'https://app.example.com/app/billing',
    invoicesUrl: 'https://app.example.com/app/invoices',
    usageUrl: 'https://app.example.com/app/usage',
    payUrl: 'https://app.example.com/app/invoices?invoice=INV-2026-0042',
    inviteUrl: 'https://app.example.com/invite/sample-token',
    roleLabel: 'Support agent',
    resetUrl: 'https://app.example.com/reset/sample-token',
    signUrl: 'https://app.example.com/contracts/sample-token',
    contractUrl: 'https://app.example.com/contracts/CTR-2026-0007',
    ticketUrl: 'https://app.example.com/app/support/TCK-1042',
    invoiceNumber: 'INV-2026-0042',
    contractNumber: 'CTR-2026-0007',
    contractTitle: 'Master Services Agreement',
    signerName: 'Priya Sharma',
    ticketNumber: 'TCK-1042',
    ticketSubject: 'Widget not loading on our checkout page',
    ticketStatus: 'In progress',
    priority: 'HIGH',
    authorName: 'Support',
    message: 'We have deployed a fix — could you confirm it is working for you now?',
    expiryHours: 48,
    expiryMinutes: 30,
    daysUntil: 7,
    percentUsed: 82,
    metricLabel: 'monthly messages',
    overagePriced: true,
    overageRateMinor: 50_000,
    overageUnit: '1,000 messages',
    ipAddress: '203.0.113.42',
    immediate: false,
    paidAt: new Date(),
    signedAt: new Date(),
    renewsAt: new Date(Date.now() + 7 * 86_400_000),
    trialEndsAt: new Date(Date.now() + 3 * 86_400_000),
    endsAt: new Date(Date.now() + 21 * 86_400_000),
    expiresAt: new Date(Date.now() + 14 * 86_400_000),
    effectiveAt: null,
    // Phase 40.9: people and access.
    signInUrl: 'https://app.example.com/admin/login',
    loginId: 'priya.sharma',
    email: 'priya@acmeretail.example',
    roleNames: 'Sales',
    roleName: 'Editor',
    createdBy: 'Ravi Shah',
    changedBy: 'Ravi Shah',
    assignedBy: 'Ravi Shah',
    placeName: 'the admin console',
    gained: ['Usage and AI cost: View usage and AI cost'],
    lost: ['Leads: Delete leads'],
    signedOut: true,
    changedAt: new Date(),
    attempts: 5,
    minutes: 15,
    contactName: 'Priya Sharma',
    stage: 'NEW',
    leadUrl: 'https://app.example.com/admin/leads/sample',
  };

  // A couple of templates read better with a specific shape.
  if (key === 'subscription.plan_changed') return { ...base, effectiveAt: null };
  if (key === 'subscription.cancelled') return { ...base, immediate: false };

  return base;
}

/**
 * Write the code defaults into the database.
 *
 * Called by the seed. Idempotent: a key that already has a stored version is
 * left alone, so re-seeding never overwrites an admin's edit.
 */
export async function seedTemplates() {
  let created = 0;

  for (const [key, definition] of Object.entries(EMAIL_TEMPLATES)) {
    const existing = await runAsSystem('check for a stored template', () =>
      prisma.emailTemplate.findFirst({ where: { key } }),
    );
    if (existing) continue;

    await runAsSystem('seed an email template', () =>
      prisma.emailTemplate.create({
        data: {
          key,
          version: 1,
          name: definition.name,
          category: definition.category,
          subject: definition.subject,
          htmlBody: definition.body,
          variables: extractVariables(definition.body),
          isActive: true,
        },
      }),
    );
    created += 1;
  }

  if (created > 0) log.info({ created }, 'Email templates seeded');
  return { created, total: Object.keys(EMAIL_TEMPLATES).length };
}
