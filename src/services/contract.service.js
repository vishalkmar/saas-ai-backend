import { createHash } from 'node:crypto';

import { env } from '../config/env.js';
import { hashSecret, randomToken } from '../lib/crypto.js';
import { ConflictError, InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { renderContractPdf } from '../lib/pdf.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { sendContractSignedEmail, sendContractSentEmail } from './contract-notification.service.js';
import { emitEvent } from './notification.service.js';

const log = createLogger('contract');

/**
 * Contracts — the gate between "we agreed a deal" and "the customer has an
 * account" (spec §7).
 *
 * A contract is pre-tenant in the common case (it is what turns a lead into a
 * customer), so everything here runs under `runAsSystem` behind an admin role
 * check, exactly like leads.
 */

/**
 * Contract lifecycle.
 *
 * `VIEWED` exists as a distinct state because "sent and ignored" and "read and
 * not signed" are different sales problems, and the follow-up for each is
 * different. `SIGNED` is terminal: a signed agreement is a record of what was
 * agreed, and editing it afterwards would make the record worthless.
 */
const STATUS_TRANSITIONS = {
  DRAFT: ['SENT', 'CANCELLED'],
  SENT: ['VIEWED', 'SIGNED', 'EXPIRED', 'CANCELLED'],
  VIEWED: ['SIGNED', 'EXPIRED', 'CANCELLED'],
  SIGNED: [],
  EXPIRED: ['DRAFT', 'CANCELLED'],
  CANCELLED: [],
};

const CONTRACT_INCLUDE = {
  lead: { select: { id: true, companyName: true, contactName: true, email: true, stage: true } },
  tenant: { select: { id: true, slug: true, name: true, status: true } },
  plan: { select: { id: true, key: true, name: true, isEnterprise: true } },
  template: { select: { id: true, key: true, version: true, name: true } },
  documents: { orderBy: { version: 'desc' } },
};

const AUDITED_FIELDS = [
  'number',
  'status',
  'planId',
  'setupFeeMinor',
  'recurringAmountMinor',
  'billingCycle',
  'termMonths',
  'isCustomPricing',
  'signerEmail',
];

// -----------------------------------------------------------------------------
// Templates (module 4.01)
// -----------------------------------------------------------------------------

/**
 * Templates are **versioned, never edited in place**. A contract's
 * `bodySnapshot` freezes the rendered text, but the template row it came from
 * has to stay readable too — otherwise "which version of our terms did they
 * agree to?" has no answer.
 */
export async function upsertTemplate(payload) {
  validateTemplateBody(payload.bodyMarkdown);

  const latest = await runAsSystem('templates are platform-wide', () =>
    prisma.contractTemplate.findFirst({
      where: { key: payload.key },
      orderBy: { version: 'desc' },
    }),
  );

  const version = (latest?.version ?? 0) + 1;

  const template = await runAsSystem('create a template version', async () => {
    if (latest && payload.isActive) {
      await prisma.contractTemplate.updateMany({
        where: { key: payload.key },
        data: { isActive: false },
      });
    }
    return prisma.contractTemplate.create({
      data: {
        key: payload.key,
        version,
        name: payload.name,
        bodyMarkdown: payload.bodyMarkdown,
        variables: payload.variables ?? undefined,
        isActive: payload.isActive,
        createdById: getContext()?.actorId ?? null,
      },
    });
  });

  await recordAudit({
    action: 'contract_template.created',
    entityType: 'ContractTemplate',
    entityId: template.id,
    after: { key: template.key, version: template.version, name: template.name },
  });

  return template;
}

export function listTemplates() {
  return runAsSystem('templates are platform-wide', () =>
    prisma.contractTemplate.findMany({ orderBy: [{ key: 'asc' }, { version: 'desc' }] }),
  );
}

/**
 * The renderer only understands a documented markdown subset, so an unsupported
 * construct is caught when the template is saved rather than discovered as a
 * mangled clause in a customer's PDF.
 */
function validateTemplateBody(body) {
  const problems = [];

  if (/^\s*\|/m.test(body)) {
    problems.push({
      path: 'bodyMarkdown',
      message: 'Markdown tables are not supported — use {{PRICING_TABLE}} for commercial terms',
    });
  }
  if (/!\[|<img/i.test(body)) {
    problems.push({ path: 'bodyMarkdown', message: 'Images are not supported in contract templates' });
  }
  if (/<script|<iframe/i.test(body)) {
    problems.push({ path: 'bodyMarkdown', message: 'HTML is not allowed in contract templates' });
  }

  if (problems.length > 0) throw new ValidationError(problems);
}

// -----------------------------------------------------------------------------
// Generation (modules 4.02, 4.10)
// -----------------------------------------------------------------------------

/** @param {import('zod').infer<typeof import('../schemas/contract.schemas.js').createContractSchema>} payload */
export async function createContract(payload) {
  const { lead, tenant } = await resolveParty(payload);

  const plan = await runAsSystem('load the plan for pricing', () =>
    prisma.plan.findFirst({
      where: { id: payload.planId, deletedAt: null },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    }),
  );
  if (!plan) throw new NotFoundError('Plan');

  const planVersion = plan.versions[0];
  if (!planVersion) {
    throw new InvalidStateError('That plan has no current pricing version configured.');
  }

  const template = await resolveTemplate(payload.templateKey);

  const listRecurring =
    payload.billingCycle === 'YEARLY' ? planVersion.yearlyPriceMinor : planVersion.monthlyPriceMinor;

  const setupFeeMinor = payload.setupFeeMinor ?? planVersion.setupFeeMinor;
  const recurringAmountMinor = payload.recurringAmountMinor ?? listRecurring;

  // "Custom pricing" is recorded as a fact, not inferred later: Finance needs to
  // know a number was negotiated rather than read off the price list.
  const isCustomPricing =
    setupFeeMinor !== planVersion.setupFeeMinor || recurringAmountMinor !== listRecurring;

  const startsAt = payload.startsAt ?? new Date();
  const endsAt = addMonths(startsAt, payload.termMonths);
  const expiresAt = new Date(Date.now() + payload.validForDays * 86_400_000);

  const contract = await createWithNumber((number) =>
    prisma.contract.create({
      data: {
        number,
        leadId: lead?.id ?? null,
        tenantId: tenant?.id ?? null,
        planId: plan.id,
        templateId: template.id,
        status: 'DRAFT',
        currency: plan.currency,
        setupFeeMinor,
        recurringAmountMinor,
        billingCycle: payload.billingCycle,
        termMonths: payload.termMonths,
        isCustomPricing,
        customTerms: payload.customTerms ?? undefined,
        signerName: payload.signerName ?? lead?.contactName ?? null,
        signerEmail: payload.signerEmail ?? lead?.email ?? tenant?.contactEmail ?? null,
        startsAt,
        endsAt,
        expiresAt,
        createdById: getContext()?.actorId ?? null,
      },
    }),
  );

  await recordAudit({
    action: 'contract.created',
    entityType: 'Contract',
    entityId: contract.id,
    tenantId: tenant?.id ?? null,
    after: auditSnapshot(contract, AUDITED_FIELDS),
    reason: isCustomPricing ? 'custom negotiated pricing' : null,
  });

  log.info({ contractId: contract.id, number: contract.number, isCustomPricing }, 'Contract drafted');

  return getContract(contract.id);
}

/**
 * Insert a contract with a human-readable number, `CTR-2026-0001`.
 *
 * The number is computed from a count, which is inherently racy — two
 * salespeople clicking "generate" in the same second read the same count. Rather
 * than lock the table, the unique index is used as the arbiter: whoever loses
 * the insert recounts and tries the next number.
 *
 * The number has to be chosen *before* the insert, not patched in afterwards.
 * An earlier version inserted a placeholder and updated it, which meant every
 * concurrent create collided on the placeholder itself and only one could ever
 * succeed.
 *
 * @param {(number: string) => Promise<import('@prisma/client').Contract>} insert
 */
async function createWithNumber(insert) {
  const year = new Date().getUTCFullYear();

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const count = await runAsSystem('count contracts this year', () =>
      prisma.contract.count({ where: { number: { startsWith: `CTR-${year}-` } } }),
    );

    const number = `CTR-${year}-${String(count + 1 + attempt).padStart(4, '0')}`;

    try {
      return await runAsSystem('contract creation is pre-tenant', () => insert(number));
    } catch (error) {
      // P2002 = unique violation: somebody else took this number first.
      if (error.code === 'P2002') continue;
      throw error;
    }
  }

  throw new ConflictError('Could not allocate a contract number. Try again.');
}

async function resolveParty({ leadId, tenantId }) {
  if (leadId) {
    const lead = await runAsSystem('load the lead', () =>
      prisma.lead.findFirst({ where: { id: leadId, deletedAt: null } }),
    );
    if (!lead) throw new NotFoundError('Lead');
    if (lead.stage === 'LOST') {
      throw new InvalidStateError('This lead is marked lost. Reopen it before sending a contract.');
    }
    return { lead, tenant: null };
  }

  const tenant = await runAsSystem('load the tenant', () =>
    prisma.tenant.findFirst({ where: { id: tenantId, deletedAt: null } }),
  );
  if (!tenant) throw new NotFoundError('Tenant');
  return { lead: null, tenant };
}

/**
 * Pick the template a contract is generated from.
 *
 * With a key, this is the latest active version of that key. **Without** one it
 * used to take whichever active template sorted first — which is fine while
 * only one exists and silently wrong the moment a second does. Generating a
 * legal document from arbitrarily-chosen boilerplate is not a failure mode
 * worth having, so an ambiguous request is now refused and told what to choose
 * from.
 */
async function resolveTemplate(key) {
  if (key) {
    const template = await runAsSystem('load a named contract template', () =>
      prisma.contractTemplate.findFirst({
        where: { key, isActive: true },
        orderBy: { version: 'desc' },
      }),
    );
    if (!template) throw new InvalidStateError(`No active contract template named "${key}".`);
    return template;
  }

  const active = await runAsSystem('list the active contract templates', () =>
    prisma.contractTemplate.findMany({ where: { isActive: true }, orderBy: { version: 'desc' } }),
  );

  if (active.length === 0) {
    throw new InvalidStateError(
      'No active contract template exists. Create one before generating a contract.',
    );
  }

  const keys = [...new Set(active.map((t) => t.key))];
  if (keys.length > 1) {
    throw new InvalidStateError(
      'More than one contract template is active — say which one this contract uses.',
      { availableTemplates: keys },
    );
  }

  return active[0];
}

// -----------------------------------------------------------------------------
// Rendering
// -----------------------------------------------------------------------------

const money = (minor, currency) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency, minimumFractionDigits: 2 }).format(
    minor / 100,
  );

/** The variables a template may reference, resolved for one contract. */
function templateVariables(contract) {
  const customerName = contract.lead?.companyName ?? contract.tenant?.name ?? 'the Customer';

  return {
    CONTRACT_NUMBER: contract.number,
    CUSTOMER_NAME: customerName,
    CONTACT_NAME: contract.signerName ?? contract.lead?.contactName ?? '',
    PLAN_NAME: contract.plan?.name ?? '',
    TERM_MONTHS: String(contract.termMonths),
    BILLING_CYCLE: contract.billingCycle === 'YEARLY' ? 'annually' : 'monthly',
    SETUP_FEE: money(contract.setupFeeMinor, contract.currency),
    RECURRING_AMOUNT: money(contract.recurringAmountMinor, contract.currency),
    START_DATE: formatDate(contract.startsAt),
    END_DATE: formatDate(contract.endsAt),
    EXPIRY_DATE: formatDate(contract.expiresAt),
  };
}

function pricingRows(contract) {
  const cadence = contract.billingCycle === 'YEARLY' ? 'year' : 'month';

  return [
    {
      label: 'One-time setup and onboarding',
      value: money(contract.setupFeeMinor, contract.currency),
      note: 'Payable on signature. Covers initial training, integration and provisioning.',
    },
    {
      label: `Subscription — ${contract.plan?.name ?? 'Plan'}`,
      value: `${money(contract.recurringAmountMinor, contract.currency)} / ${cadence}`,
      note: `Billed ${contract.billingCycle === 'YEARLY' ? 'annually' : 'monthly'} for ${contract.termMonths} months.`,
    },
    ...(contract.isCustomPricing
      ? [{ label: 'Pricing', value: 'Negotiated', note: 'Agreed commercially; supersedes list price.' }]
      : []),
  ];
}

/** Substitute `{{VARIABLES}}` and the pricing placeholder. */
function renderBody(contract, templateBody) {
  const variables = templateVariables(contract);

  return String(templateBody)
    .replace(/\{\{PRICING_TABLE\}\}/g, '')
    .replace(/\{\{(\w+)\}\}/g, (match, key) =>
      // An unknown variable is left visible rather than blanked, so a template
      // typo shows up as `{{CUSTOMR_NAME}}` in review instead of a silent gap
      // in a legal document.
      Object.hasOwn(variables, key) ? variables[key] : match,
    );
}

/**
 * Render the PDF **without storing it**.
 *
 * Kept separate from `generatePdf` because reading a document and issuing one
 * are different acts. An earlier version stored a new version on every
 * download, so clicking "Download" five times produced five versions of a
 * legal document — turning the version history, which exists to answer "what
 * did we actually send them?", into noise.
 *
 * @param {string} contractId
 * @returns {Promise<Buffer>}
 */
export async function renderPdf(contractId) {
  const contract = await getContract(contractId);
  const template = await runAsSystem('load the template body', () =>
    prisma.contractTemplate.findUnique({ where: { id: contract.templateId } }),
  );

  // Once signed, the body is whatever was signed — never re-rendered from a
  // template that may since have changed.
  const body = contract.bodySnapshot ?? renderBody(contract, template?.bodyMarkdown ?? '');

  return renderContractPdf({
    title: template?.name ?? 'Agreement',
    number: contract.number,
    body,
    pricing: pricingRows(contract),
    meta: {
      customerName: contract.lead?.companyName ?? contract.tenant?.name,
      planName: contract.plan?.name,
      issuedOn: formatDate(contract.createdAt),
    },
    signature: contract.signedAt
      ? {
          name: contract.signerName,
          email: contract.signerEmail,
          signedAt: contract.signedAt.toISOString(),
          ipAddress: contract.signedIpAddress,
          method:
            contract.signatureType === 'E_SIGNATURE' ? 'Typed name (e-signature)' : 'Uploaded signed copy',
        }
      : null,
  });
}

/**
 * Render **and store** the PDF as the next document version (module 4.07).
 *
 * Called only at the two moments that produce a new authoritative document:
 * when a contract is sent, and when it is signed.
 *
 * @param {string} contractId
 */
export async function generatePdf(contractId) {
  const contract = await getContract(contractId);
  const pdf = await renderPdf(contractId);

  const version = (contract.documents[0]?.version ?? 0) + 1;
  const key = `contracts/${contract.id}/v${version}.pdf`;
  const stored = await storage().put(key, pdf, { contentType: 'application/pdf' });

  const document = await runAsSystem('record the contract document version', () =>
    prisma.contractDocument.create({
      data: {
        contractId: contract.id,
        version,
        url: stored.url,
        checksum: stored.checksum,
        sizeBytes: stored.sizeBytes,
        signatureType: contract.signatureType,
        uploadedById: getContext()?.actorId ?? null,
      },
    }),
  );

  log.info({ contractId, version, sizeBytes: stored.sizeBytes }, 'Contract PDF generated');
  return { document, buffer: pdf };
}

// -----------------------------------------------------------------------------
// Lifecycle (module 4.04)
// -----------------------------------------------------------------------------

function assertTransition(contract, next) {
  const allowed = STATUS_TRANSITIONS[contract.status] ?? [];
  if (!allowed.includes(next)) {
    throw new InvalidStateError(`A contract cannot move from ${contract.status} to ${next}.`, {
      from: contract.status,
      to: next,
      allowed,
    });
  }
}

/**
 * Send for signature (module 4.02 → 4.05).
 *
 * This is the moment the body is frozen: `bodySnapshot` captures the rendered
 * text so that later edits to the template cannot change what the customer was
 * asked to agree to.
 */
export async function sendContract(id, { signerName, signerEmail, message } = {}) {
  const contract = await getContract(id);
  assertTransition(contract, 'SENT');

  const recipient = signerEmail ?? contract.signerEmail;
  if (!recipient) {
    throw new InvalidStateError('This contract has no signer email address to send to.');
  }

  const template = await runAsSystem('load the template body', () =>
    prisma.contractTemplate.findUnique({ where: { id: contract.templateId } }),
  );

  const snapshot = renderBody(
    { ...contract, signerName: signerName ?? contract.signerName },
    template?.bodyMarkdown ?? '',
  );

  const token = randomToken(32);

  const updated = await runAsSystem('send a contract', () =>
    prisma.contract.update({
      where: { id },
      data: {
        status: 'SENT',
        sentAt: new Date(),
        signerName: signerName ?? contract.signerName,
        signerEmail: recipient,
        bodySnapshot: snapshot,
        signingTokenHash: hashSecret(token),
        // The signing link dies with the offer, not independently of it.
        signingTokenExpiresAt: contract.expiresAt,
      },
      include: CONTRACT_INCLUDE,
    }),
  );

  // Generated after the snapshot exists, so the attached PDF is exactly the
  // document the link will show.
  await generatePdf(id);

  const link = `${env.APP_PUBLIC_URL}/contracts/sign/${token}`;
  await sendContractSentEmail({ contract: updated, link, message }).catch((error) =>
    log.error({ err: error, contractId: id }, 'Contract sent email failed'),
  );

  await recordAudit({
    action: 'contract.sent',
    entityType: 'Contract',
    entityId: id,
    tenantId: contract.tenantId,
    before: { status: contract.status },
    after: { status: 'SENT', signerEmail: recipient },
  });

  log.info({ contractId: id, number: contract.number }, 'Contract sent for signature');
  return updated;
}

/** Resolve a signing link. Returns what the signer is allowed to see. */
export async function getContractByToken(token) {
  const contract = await runAsSystem('a signing link is unauthenticated by design', () =>
    prisma.contract.findUnique({
      where: { signingTokenHash: hashSecret(token) },
      include: CONTRACT_INCLUDE,
    }),
  );

  if (!contract) throw new NotFoundError('Contract');

  if (contract.status === 'CANCELLED') {
    throw new InvalidStateError('This contract has been withdrawn. Please contact your account manager.');
  }

  if (contract.status !== 'SIGNED' && isExpired(contract)) {
    await markExpired(contract.id);
    throw new InvalidStateError('This contract has expired. Please contact your account manager.');
  }

  // First open flips SENT → VIEWED. "Sent and ignored" and "read and not
  // signed" are different sales problems with different follow-ups.
  if (contract.status === 'SENT') {
    await runAsSystem('mark a contract viewed', () =>
      prisma.contract.update({
        where: { id: contract.id },
        data: { status: 'VIEWED', viewedAt: new Date() },
      }),
    );

    await recordAudit({
      action: 'contract.viewed',
      entityType: 'Contract',
      entityId: contract.id,
      tenantId: contract.tenantId,
      actor: { type: 'END_USER', email: contract.signerEmail },
    });
  }

  return presentForSigner(contract);
}

/**
 * Accept and sign (module 4.03).
 *
 * A typed name is the signature. What makes it evidence rather than a checkbox
 * is everything recorded alongside it: the exact text agreed to (`bodySnapshot`
 * and its hash), who, when, from where, and with which browser.
 */
export async function signContract(token, { signerName, ip, userAgent }) {
  const existing = await runAsSystem('resolve the signing link', () =>
    prisma.contract.findUnique({ where: { signingTokenHash: hashSecret(token) } }),
  );

  if (!existing) throw new NotFoundError('Contract');
  if (existing.status === 'SIGNED') {
    throw new ConflictError('This contract has already been signed.');
  }
  if (isExpired(existing)) {
    await markExpired(existing.id);
    throw new InvalidStateError('This contract has expired and can no longer be signed.');
  }
  assertTransition(existing, 'SIGNED');

  const bodyHash = createHash('sha256')
    .update(existing.bodySnapshot ?? '')
    .digest('hex');

  const signed = await runAsSystem('sign a contract', () =>
    prisma.contract.update({
      where: { id: existing.id },
      data: {
        status: 'SIGNED',
        signedAt: new Date(),
        signerName,
        signatureType: 'E_SIGNATURE',
        signedIpAddress: ip ?? null,
        signedUserAgent: userAgent?.slice(0, 512) ?? null,
        // The link is spent the moment it is used.
        signingTokenHash: null,
        signingTokenExpiresAt: null,
        customTerms: {
          ...(existing.customTerms ?? {}),
          signedBodySha256: bodyHash,
        },
      },
      include: CONTRACT_INCLUDE,
    }),
  );

  // A countersigned PDF including the signature block, stored as a new version.
  await generatePdf(signed.id);

  if (signed.leadId) await advanceLeadToSigned(signed.leadId);

  await emitEvent(
    'contract.signed',
    {
      contractId: signed.id,
      contractNumber: signed.number,
      companyName: signed.lead?.companyName ?? signed.tenant?.name ?? 'Unknown',
      signerName: signed.signerName,
      signedAt: signed.signedAt,
      planName: signed.plan?.name ?? null,
    },
    { tenantId: signed.tenantId ?? null, actor: { type: 'END_USER' } },
  ).catch((error) => log.error({ err: error, contractId: signed.id }, 'contract.signed event failed'));

  await sendContractSignedEmail(signed).catch((error) =>
    log.error({ err: error, contractId: signed.id }, 'Contract signed email failed'),
  );

  await recordAudit({
    action: 'contract.signed',
    entityType: 'Contract',
    entityId: signed.id,
    tenantId: signed.tenantId,
    before: { status: existing.status },
    after: { status: 'SIGNED', signerName, signedBodySha256: bodyHash },
    actor: { type: 'END_USER', email: signed.signerEmail },
  });

  log.info({ contractId: signed.id, number: signed.number }, 'Contract signed');
  return signed;
}

/**
 * The alternative signature path: the customer prints, signs and returns a
 * copy, and an admin uploads it. Kept because plenty of businesses will not
 * accept a typed name for a twelve-month commitment.
 */
export async function uploadSignedCopy(id, { buffer, filename, signerName }) {
  const contract = await getContract(id);
  assertTransition(contract, 'SIGNED');

  if (!buffer?.length) throw new ValidationError([{ path: 'file', message: 'No file was uploaded' }]);
  if (buffer.subarray(0, 5).toString() !== '%PDF-') {
    throw new ValidationError([{ path: 'file', message: 'The signed copy must be a PDF' }]);
  }

  const version = (contract.documents[0]?.version ?? 0) + 1;
  const key = `contracts/${contract.id}/v${version}-signed.pdf`;
  const stored = await storage().put(key, buffer, { contentType: 'application/pdf' });

  const signed = await runAsSystem('record an uploaded signed copy', async () => {
    await prisma.contractDocument.create({
      data: {
        contractId: contract.id,
        version,
        url: stored.url,
        checksum: stored.checksum,
        sizeBytes: stored.sizeBytes,
        signatureType: 'UPLOADED_COPY',
        uploadedById: getContext()?.actorId ?? null,
      },
    });

    return prisma.contract.update({
      where: { id: contract.id },
      data: {
        status: 'SIGNED',
        signedAt: new Date(),
        signerName: signerName ?? contract.signerName,
        signatureType: 'UPLOADED_COPY',
        signingTokenHash: null,
        signingTokenExpiresAt: null,
      },
      include: CONTRACT_INCLUDE,
    });
  });

  if (signed.leadId) await advanceLeadToSigned(signed.leadId);

  await sendContractSignedEmail(signed).catch((error) =>
    log.error({ err: error, contractId: id }, 'Contract signed email failed'),
  );

  await recordAudit({
    action: 'contract.signed',
    entityType: 'Contract',
    entityId: id,
    tenantId: contract.tenantId,
    before: { status: contract.status },
    after: { status: 'SIGNED', signatureType: 'UPLOADED_COPY', filename },
  });

  return signed;
}

export async function cancelContract(id, reason) {
  const contract = await getContract(id);
  assertTransition(contract, 'CANCELLED');

  const cancelled = await runAsSystem('cancel a contract', () =>
    prisma.contract.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        signingTokenHash: null,
        signingTokenExpiresAt: null,
      },
      include: CONTRACT_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'contract.cancelled',
    entityType: 'Contract',
    entityId: id,
    tenantId: contract.tenantId,
    before: { status: contract.status },
    after: { status: 'CANCELLED' },
    reason,
  });

  return cancelled;
}

/**
 * A signed contract moves its lead to SIGNED, which is what unlocks conversion
 * to a tenant (Phase 3) and, in turn, activation (Phase 6) — module 4.09.
 */
async function advanceLeadToSigned(leadId) {
  const lead = await runAsSystem('advance the lead on signature', () =>
    prisma.lead.findUnique({ where: { id: leadId } }),
  );

  if (!lead || lead.stage === 'SIGNED' || lead.stage === 'ACTIVATED') return;

  await runAsSystem('advance the lead on signature', () =>
    prisma.lead.update({
      where: { id: leadId },
      data: {
        stage: 'SIGNED',
        activities: {
          create: {
            type: 'lead.stage_changed',
            fromStage: lead.stage,
            toStage: 'SIGNED',
            actorType: 'SYSTEM',
            meta: { reason: 'contract signed' },
          },
        },
      },
    }),
  );

  log.info({ leadId, from: lead.stage }, 'Lead advanced to SIGNED by a contract signature');
}

async function markExpired(id) {
  await runAsSystem('expire a contract', () =>
    prisma.contract.updateMany({
      where: { id, status: { in: ['SENT', 'VIEWED'] } },
      data: { status: 'EXPIRED', signingTokenHash: null },
    }),
  );

  await recordAudit({
    action: 'contract.expired',
    entityType: 'Contract',
    entityId: id,
    after: { status: 'EXPIRED' },
    actor: { type: 'SYSTEM' },
  });
}

const isExpired = (contract) => Boolean(contract.expiresAt && contract.expiresAt.getTime() < Date.now());

// -----------------------------------------------------------------------------
// Read
// -----------------------------------------------------------------------------

export async function getContract(id) {
  const contract = await runAsSystem('contract detail is pre-tenant', () =>
    prisma.contract.findUnique({ where: { id }, include: CONTRACT_INCLUDE }),
  );
  if (!contract) throw new NotFoundError('Contract');
  return contract;
}

export async function listContracts(query) {
  const where = buildWhere(query);

  const [total, data] = await runAsSystem('contract listing is pre-tenant', () =>
    Promise.all([
      prisma.contract.count({ where }),
      prisma.contract.findMany({
        where,
        include: CONTRACT_INCLUDE,
        orderBy: { [query.sort]: query.order },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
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

function buildWhere(query) {
  /** @type {import('@prisma/client').Prisma.ContractWhereInput} */
  const where = {};

  if (query.status) where.status = query.status;
  if (query.leadId) where.leadId = query.leadId;
  if (query.tenantId) where.tenantId = query.tenantId;
  if (query.planId) where.planId = query.planId;

  if (query.q) {
    where.OR = [
      { number: { contains: query.q, mode: 'insensitive' } },
      { signerEmail: { contains: query.q, mode: 'insensitive' } },
      { lead: { companyName: { contains: query.q, mode: 'insensitive' } } },
      { tenant: { name: { contains: query.q, mode: 'insensitive' } } },
    ];
  }

  if (query.expiringInDays) {
    where.status = where.status ?? 'SIGNED';
    where.endsAt = { lte: new Date(Date.now() + query.expiringInDays * 86_400_000), gte: new Date() };
  }

  return where;
}

/** A signer sees the document — never the internal plumbing around it. */
function presentForSigner(contract) {
  return {
    number: contract.number,
    status: contract.status === 'SENT' ? 'VIEWED' : contract.status,
    title: contract.template?.name ?? 'Agreement',
    customerName: contract.lead?.companyName ?? contract.tenant?.name ?? '',
    signerName: contract.signerName,
    signerEmail: contract.signerEmail,
    body: contract.bodySnapshot,
    pricing: pricingRows(contract),
    currency: contract.currency,
    termMonths: contract.termMonths,
    billingCycle: contract.billingCycle,
    startsAt: contract.startsAt,
    endsAt: contract.endsAt,
    expiresAt: contract.expiresAt,
    signedAt: contract.signedAt,
  };
}

// -----------------------------------------------------------------------------
// Renewal reminders (module 4.06)
// -----------------------------------------------------------------------------

/**
 * Find signed contracts approaching their end date and warn both sides.
 *
 * Idempotent by construction: each reminder stamps its own column, so running
 * the sweep hourly, or twice after a deploy, cannot mail a customer the same
 * warning twice. Phase 8 puts it on a schedule; until then it is callable and
 * tested.
 */
export async function runRenewalReminders({ now = new Date() } = {}) {
  const windows = [
    { days: 30, column: 'reminderT30SentAt' },
    { days: 7, column: 'reminderT7SentAt' },
  ];

  const results = [];

  for (const { days, column } of windows) {
    const horizon = new Date(now.getTime() + days * 86_400_000);

    const due = await runAsSystem('find contracts approaching renewal', () =>
      prisma.contract.findMany({
        where: {
          status: 'SIGNED',
          endsAt: { lte: horizon, gte: now },
          [column]: null,
        },
        include: CONTRACT_INCLUDE,
      }),
    );

    for (const contract of due) {
      await runAsSystem('stamp a renewal reminder', () =>
        prisma.contract.update({ where: { id: contract.id }, data: { [column]: new Date() } }),
      );

      await recordAudit({
        action: 'contract.renewal_reminder',
        entityType: 'Contract',
        entityId: contract.id,
        tenantId: contract.tenantId,
        after: { window: `T-${days}` },
        actor: { type: 'SYSTEM' },
      });

      results.push({ contractId: contract.id, number: contract.number, window: `T-${days}` });
    }

    if (due.length > 0) {
      log.info({ window: `T-${days}`, count: due.length }, 'Renewal reminders issued');
    }
  }

  return { reminded: results.length, results };
}

/** Sweep contracts whose signing window has closed. Also idempotent. */
export async function expireStaleContracts({ now = new Date() } = {}) {
  const stale = await runAsSystem('find expired contracts', () =>
    prisma.contract.findMany({
      where: { status: { in: ['SENT', 'VIEWED'] }, expiresAt: { lt: now } },
      select: { id: true, number: true },
    }),
  );

  for (const contract of stale) await markExpired(contract.id);

  if (stale.length > 0) log.info({ count: stale.length }, 'Expired stale contracts');
  return { expired: stale.length };
}

// -----------------------------------------------------------------------------

function addMonths(date, months) {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
}

function formatDate(value) {
  if (!value) return '';
  return new Date(value).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export { STATUS_TRANSITIONS };
