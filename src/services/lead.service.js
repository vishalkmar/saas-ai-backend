import { env } from '../config/env.js';
import { ConflictError, InvalidStateError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { emitEvent } from './notification.service.js';
import { acknowledgeLead, notifySalesOfNewLead } from './lead-notification.service.js';
import { actorName, notifyStaff } from './people-notification.service.js';
import { maskEmail } from '../lib/pii.js';

const log = createLogger('lead');

/**
 * The lead pipeline — the entry point of the whole business.
 *
 * Leads are pre-tenant by definition, so every query here runs under
 * `runAsSystem`: there is no tenant to scope to yet, and the routes above are
 * behind an admin role check.
 */

/**
 * Allowed stage transitions.
 *
 * Modelled explicitly rather than letting any stage become any other, because
 * the pipeline is a report as much as a workflow: a lead that jumps from NEW to
 * SIGNED without a contract ever being sent makes the conversion funnel lie.
 *
 * `ACTIVATED` is not reachable from this map at all — it is set only by the
 * Phase 6 provisioning engine, as a consequence of a tenant going live.
 */
const STAGE_TRANSITIONS = {
  NEW: ['CONTACTED', 'LOST'],
  CONTACTED: ['CONTRACT_SENT', 'NEW', 'LOST'],
  CONTRACT_SENT: ['SIGNED', 'CONTACTED', 'LOST'],
  SIGNED: ['CONTRACT_SENT', 'LOST'],
  ACTIVATED: [],
  LOST: ['NEW', 'CONTACTED'],
};

const LEAD_INCLUDE = {
  owner: { select: { id: true, firstName: true, lastName: true, email: true } },
  interestedPlan: { select: { id: true, key: true, name: true } },
  convertedTenant: { select: { id: true, slug: true, name: true, status: true } },
};

const AUDITED_FIELDS = [
  'companyName',
  'contactName',
  'email',
  'phone',
  'stage',
  'ownerId',
  'interestedPlanId',
  'nextFollowUpAt',
];

// -----------------------------------------------------------------------------
// Capture
// -----------------------------------------------------------------------------

/**
 * A submission from the public marketing site.
 *
 * @param {object} params
 * @param {object} params.payload  validated `publicLeadSchema` body
 * @param {string} [params.referrer]
 * @param {string} [params.ip]
 */
export async function captureLead({ payload, referrer }) {
  const { companyFax, interestedPlanKey, ...fields } = payload;

  // Honeypot: a hidden field only a bot fills in. Answer exactly as if it
  // worked — telling a scraper it was caught just teaches it to stop filling it.
  if (companyFax) {
    log.warn({ email: maskEmail(fields.email) }, 'Discarded a lead that tripped the honeypot');
    return { id: null, discarded: true };
  }

  const interestedPlan = interestedPlanKey
    ? await runAsSystem('resolve plan by key for an anonymous submission', () =>
        prisma.plan.findUnique({ where: { key: interestedPlanKey } }),
      )
    : null;

  // Deduplicate on a live pipeline entry for the same address: somebody
  // clicking submit twice, or filling the form again a day later, is one lead
  // with two touches — not two leads for a salesperson to chase separately.
  const existing = await runAsSystem('find an open lead for this address', () =>
    prisma.lead.findFirst({
      where: { email: fields.email, deletedAt: null, stage: { notIn: ['ACTIVATED', 'LOST'] } },
      orderBy: { createdAt: 'desc' },
    }),
  );

  if (existing) {
    await runAsSystem('record a repeat enquiry', () =>
      prisma.leadActivity.create({
        data: {
          leadId: existing.id,
          type: 'lead.re_enquired',
          actorType: 'END_USER',
          meta: { message: fields.message ?? null, referrer: referrer ?? null },
        },
      }),
    );

    log.info({ leadId: existing.id }, 'Repeat enquiry recorded against an existing lead');
    return { id: existing.id, duplicate: true };
  }

  const lead = await runAsSystem('create a lead from the public site', () =>
    prisma.lead.create({
      data: {
        ...fields,
        source: 'marketing_site',
        referrer: referrer ?? null,
        interestedPlanId: interestedPlan?.id ?? null,
        stage: 'NEW',
        activities: {
          create: {
            type: 'lead.created',
            toStage: 'NEW',
            actorType: 'END_USER',
            meta: { source: 'marketing_site', referrer: referrer ?? null },
          },
        },
      },
      include: LEAD_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'lead.created',
    entityType: 'Lead',
    entityId: lead.id,
    after: auditSnapshot(lead, AUDITED_FIELDS),
    actor: { type: 'END_USER', email: lead.email },
  });

  // Sales is told out of band; a failure to notify must not fail the capture,
  // because the lead itself is already safely recorded.
  /*
   * Fire-and-forget, exactly like the email beside it. The lead is already
   * saved; a notification failure must not turn a captured enquiry into a 500
   * for a prospect who filled in a form.
   */
  emitEvent(
    'lead.submitted',
    {
      leadId: lead.id,
      companyName: lead.companyName,
      contactName: lead.contactName,
      email: lead.email,
      planInterest: lead.interestedPlan?.name ?? null,
      notes: lead.message ?? null,
    },
    { actor: { type: 'END_USER' } },
  ).catch((error) => log.error({ err: error, leadId: lead.id }, 'lead.submitted event failed'));

  notifySalesOfNewLead(lead).catch((error) =>
    log.error({ err: error, leadId: lead.id }, 'Failed to notify sales of a new lead'),
  );
  acknowledgeLead(lead).catch((error) =>
    log.error({ err: error, leadId: lead.id }, 'Failed to acknowledge a new lead'),
  );

  log.info({ leadId: lead.id, company: lead.companyName }, 'Lead captured');
  return { id: lead.id, created: true };
}

/** A salesperson entering a lead they took by phone or at an event. */
export async function createLead(payload) {
  const lead = await runAsSystem('admin lead creation is pre-tenant', () =>
    prisma.lead.create({
      data: {
        ...payload,
        source: payload.source ?? 'manual',
        stage: 'NEW',
        activities: {
          create: {
            type: 'lead.created',
            toStage: 'NEW',
            actorType: 'ADMIN_STAFF',
            actorId: getContext()?.actorId ?? null,
            meta: { source: payload.source ?? 'manual' },
          },
        },
      },
      include: LEAD_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'lead.created',
    entityType: 'Lead',
    entityId: lead.id,
    after: auditSnapshot(lead, AUDITED_FIELDS),
  });

  if (lead.ownerId && lead.ownerId !== getContext()?.actorId) await tellLeadOwner(lead);
  return lead;
}

/** Phase 40.9: a lead given to somebody is theirs to hear about. */
async function tellLeadOwner(lead) {
  await notifyStaff(lead.ownerId, {
    templateKey: 'lead.assigned',
    data: {
      assignedBy: await actorName(),
      companyName: lead.companyName,
      contactName: lead.contactName,
      email: lead.email,
      stage: lead.stage,
      leadUrl: `${env.APP_PUBLIC_URL}/admin/leads/${lead.id}`,
    },
    title: `Lead assigned to you: ${lead.companyName}`,
    body: `${lead.contactName} <${lead.email}>`,
    link: `/admin/leads/${lead.id}`,
  });
}

// -----------------------------------------------------------------------------
// Read
// -----------------------------------------------------------------------------

/** @param {import('zod').infer<typeof import('../schemas/lead.schemas.js').listLeadsQuerySchema>} query */
export async function listLeads(query) {
  const where = buildWhere(query);

  const [total, data] = await runAsSystem('admin lead listing is pre-tenant', () =>
    Promise.all([
      prisma.lead.count({ where }),
      prisma.lead.findMany({
        where,
        include: LEAD_INCLUDE,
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

/**
 * The board view: every open lead grouped by stage.
 *
 * Returned as one payload rather than one request per column — five parallel
 * requests would each need their own loading state, and the board would
 * assemble itself column by column in front of the user.
 */
export async function getPipeline(query = {}) {
  const where = buildWhere({ ...query, stage: undefined });

  const leads = await runAsSystem('pipeline board is pre-tenant', () =>
    prisma.lead.findMany({
      where,
      include: LEAD_INCLUDE,
      orderBy: { updatedAt: 'desc' },
      // A board is for working, not for archaeology. Anything past this belongs
      // in the filtered list view.
      take: 500,
    }),
  );

  const columns = Object.fromEntries(
    ['NEW', 'CONTACTED', 'CONTRACT_SENT', 'SIGNED', 'ACTIVATED', 'LOST'].map((stage) => [stage, []]),
  );
  for (const lead of leads) columns[lead.stage]?.push(lead);

  return {
    columns,
    counts: Object.fromEntries(Object.entries(columns).map(([stage, rows]) => [stage, rows.length])),
  };
}

/** @param {string} id */
export async function getLead(id) {
  const lead = await runAsSystem('admin lead detail is pre-tenant', () =>
    prisma.lead.findFirst({
      where: { id, deletedAt: null },
      include: {
        ...LEAD_INCLUDE,
        notes: { orderBy: { createdAt: 'desc' } },
        activities: { orderBy: { createdAt: 'desc' }, take: 100 },
        contracts: {
          select: { id: true, number: true, status: true, signedAt: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    }),
  );

  if (!lead) throw new NotFoundError('Lead');
  return withAuthorNames(lead);
}

/** Notes and activities store only an actor id; the UI needs names. */
async function withAuthorNames(lead) {
  const ids = [...lead.notes.map((n) => n.authorId), ...lead.activities.map((a) => a.actorId)].filter(
    Boolean,
  );

  if (ids.length === 0) return lead;

  const staff = await runAsSystem('resolve actor names for the timeline', () =>
    prisma.adminStaff.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, firstName: true, lastName: true, email: true },
    }),
  );
  const byId = new Map(staff.map((s) => [s.id, s]));

  return {
    ...lead,
    notes: lead.notes.map((note) => ({ ...note, author: byId.get(note.authorId) ?? null })),
    activities: lead.activities.map((activity) => ({
      ...activity,
      actor: byId.get(activity.actorId) ?? null,
    })),
  };
}

function buildWhere(query) {
  /** @type {import('@prisma/client').Prisma.LeadWhereInput} */
  const where = { deletedAt: null };

  if (query.stage) where.stage = query.stage;
  if (query.ownerId) where.ownerId = query.ownerId;
  if (query.planId) where.interestedPlanId = query.planId;

  if (query.q) {
    where.OR = [
      { companyName: { contains: query.q, mode: 'insensitive' } },
      { contactName: { contains: query.q, mode: 'insensitive' } },
      { email: { contains: query.q, mode: 'insensitive' } },
    ];
  }

  if (query.createdFrom || query.createdTo) {
    where.createdAt = {
      ...(query.createdFrom ? { gte: query.createdFrom } : {}),
      ...(query.createdTo ? { lte: query.createdTo } : {}),
    };
  }

  // Overdue = a follow-up was promised and the date has passed.
  if (query.overdue) {
    where.nextFollowUpAt = { lt: new Date(), not: null };
    where.stage = where.stage ?? { notIn: ['ACTIVATED', 'LOST'] };
  }

  // Stalled = nothing has happened to it for N days, regardless of whether a
  // follow-up was ever scheduled. This is the one that finds forgotten leads.
  if (query.stalledDays) {
    const cutoff = new Date(Date.now() - query.stalledDays * 86_400_000);
    where.updatedAt = { lt: cutoff };
    where.stage = where.stage ?? { notIn: ['ACTIVATED', 'LOST'] };
  }

  return where;
}

// -----------------------------------------------------------------------------
// Write
// -----------------------------------------------------------------------------

/** @param {string} id @param {object} patch */
export async function updateLead(id, patch) {
  const before = await requireLead(id);

  const lead = await runAsSystem('admin lead update is pre-tenant', () =>
    prisma.lead.update({ where: { id }, data: patch, include: LEAD_INCLUDE }),
  );

  const changed = Object.keys(patch).filter((key) => String(before[key] ?? '') !== String(lead[key] ?? ''));

  if (changed.length > 0) {
    await runAsSystem('record the edit on the timeline', () =>
      prisma.leadActivity.create({
        data: {
          leadId: id,
          type: 'lead.updated',
          actorType: 'ADMIN_STAFF',
          actorId: getContext()?.actorId ?? null,
          meta: { fields: changed },
        },
      }),
    );

    await recordAudit({
      action: 'lead.updated',
      entityType: 'Lead',
      entityId: id,
      before: auditSnapshot(before, AUDITED_FIELDS),
      after: auditSnapshot(lead, AUDITED_FIELDS),
    });
  }

  // Phase 40.9: a lead given to somebody else is theirs to hear about.
  if (changed.includes('ownerId') && lead.ownerId && lead.ownerId !== getContext()?.actorId) {
    await tellLeadOwner(lead);
  }

  return lead;
}

/**
 * Move a lead along the pipeline (module 3.12 — every change is audited).
 *
 * @param {string} id
 * @param {{stage: string, reason?: string}} params
 */
export async function updateStage(id, { stage, reason }) {
  const lead = await requireLead(id);

  if (lead.stage === stage) return lead;

  const allowed = STAGE_TRANSITIONS[lead.stage] ?? [];
  if (!allowed.includes(stage)) {
    throw new InvalidStateError(`A lead cannot move from ${lead.stage} to ${stage}.`, {
      from: lead.stage,
      to: stage,
      allowed,
    });
  }

  if (stage === 'LOST' && !reason) {
    // Without a reason, "lost" is a number nobody can learn anything from.
    throw new InvalidStateError('Give a reason when marking a lead as lost.');
  }

  const updated = await runAsSystem('stage change is pre-tenant', () =>
    prisma.lead.update({
      where: { id },
      data: {
        stage,
        lostReason: stage === 'LOST' ? (reason ?? null) : null,
        activities: {
          create: {
            type: 'lead.stage_changed',
            fromStage: lead.stage,
            toStage: stage,
            actorType: 'ADMIN_STAFF',
            actorId: getContext()?.actorId ?? null,
            meta: reason ? { reason } : undefined,
          },
        },
      },
      include: LEAD_INCLUDE,
    }),
  );

  await recordAudit({
    action: 'lead.stage_changed',
    entityType: 'Lead',
    entityId: id,
    before: { stage: lead.stage },
    after: { stage },
    reason: reason ?? null,
  });

  log.info({ leadId: id, from: lead.stage, to: stage }, 'Lead stage changed');
  return updated;
}

/** @param {string} id @param {string} body */
export async function addNote(id, body) {
  await requireLead(id);
  const actorId = getContext()?.actorId ?? null;

  const note = await runAsSystem('lead note is pre-tenant', async () => {
    const created = await prisma.leadNote.create({ data: { leadId: id, authorId: actorId, body } });
    await prisma.leadActivity.create({
      data: {
        leadId: id,
        type: 'lead.note_added',
        actorType: 'ADMIN_STAFF',
        actorId,
        meta: { noteId: created.id },
      },
    });
    // Touch the lead so a noted lead stops counting as stalled.
    await prisma.lead.update({ where: { id }, data: { updatedAt: new Date() } });
    return created;
  });

  return note;
}

/**
 * Turn a signed lead into a pending Tenant (module 3.07).
 *
 * The tenant is created **PENDING**, not active. Activation is a separate,
 * explicit admin action in Phase 6 that also assigns a plan and provisions
 * credentials — conflating the two here would let a salesperson hand out a
 * working account by clicking "convert".
 *
 * @param {string} id
 * @param {object} overrides
 */
export async function convertToTenant(id, overrides = {}) {
  const lead = await requireLead(id);

  if (lead.convertedTenantId) {
    throw new ConflictError('This lead has already been converted to a customer account.', {
      tenantId: lead.convertedTenantId,
    });
  }

  if (lead.stage !== 'SIGNED') {
    throw new InvalidStateError(
      'Only a lead with a signed contract can be converted to a customer account.',
      { stage: lead.stage },
    );
  }

  const slug = overrides.slug ?? (await uniqueSlug(lead.companyName));

  const tenant = await runAsSystem('lead conversion creates the tenant', () =>
    prisma.$transaction(async (tx) => {
      const created = await tx.tenant.create({
        data: {
          slug,
          name: overrides.name ?? lead.companyName,
          contactEmail: overrides.contactEmail ?? lead.email,
          contactPhone: lead.phone,
          website: lead.website,
          status: 'PENDING',
          accountManagerId: overrides.accountManagerId ?? lead.ownerId ?? null,
        },
      });

      await tx.lead.update({
        where: { id },
        data: {
          convertedTenantId: created.id,
          activities: {
            create: {
              type: 'lead.converted',
              actorType: 'ADMIN_STAFF',
              actorId: getContext()?.actorId ?? null,
              meta: { tenantId: created.id, slug: created.slug },
            },
          },
        },
      });

      return created;
    }),
  );

  await recordAudit({
    action: 'lead.converted_to_tenant',
    entityType: 'Lead',
    entityId: id,
    tenantId: tenant.id,
    after: { tenantId: tenant.id, slug: tenant.slug, status: tenant.status },
  });

  log.info({ leadId: id, tenantId: tenant.id, slug }, 'Lead converted to a pending tenant');
  return tenant;
}

/**
 * Derive a URL-safe slug and make it unique.
 *
 * Two customers really can be called "Acme Retail", and the slug is a primary
 * key in every URL — so a collision has to be resolved at creation, not
 * discovered by a 500 on the unique index.
 */
async function uniqueSlug(companyName) {
  const base =
    companyName
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'customer';

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const taken = await runAsSystem('check slug availability', () =>
      prisma.tenant.findUnique({ where: { slug: candidate } }),
    );
    if (!taken) return candidate;
  }

  return `${base}-${Date.now().toString(36)}`;
}

/** Soft delete. Kept out of reports without destroying the audit trail. */
export async function archiveLead(id, reason) {
  const lead = await requireLead(id);

  await runAsSystem('archive lead', () =>
    prisma.lead.update({ where: { id }, data: { deletedAt: new Date() } }),
  );

  await recordAudit({
    action: 'lead.archived',
    entityType: 'Lead',
    entityId: id,
    before: auditSnapshot(lead, AUDITED_FIELDS),
    reason: reason ?? null,
  });

  return { archived: true };
}

// -----------------------------------------------------------------------------
// Export
// -----------------------------------------------------------------------------

const CSV_COLUMNS = [
  ['Company', (l) => l.companyName],
  ['Contact', (l) => l.contactName],
  ['Email', (l) => l.email],
  ['Phone', (l) => l.phone],
  ['Stage', (l) => l.stage],
  ['Owner', (l) => (l.owner ? `${l.owner.firstName} ${l.owner.lastName}` : '')],
  ['Plan interest', (l) => l.interestedPlan?.name],
  ['Source', (l) => l.source],
  ['UTM source', (l) => l.utmSource],
  ['UTM campaign', (l) => l.utmCampaign],
  ['Next follow-up', (l) => l.nextFollowUpAt?.toISOString().slice(0, 10)],
  ['Lost reason', (l) => l.lostReason],
  ['Created', (l) => l.createdAt.toISOString()],
];

/** @param {object} query same filters as `listLeads` */
export async function exportLeadsCsv(query) {
  const leads = await runAsSystem('lead export is pre-tenant', () =>
    prisma.lead.findMany({
      where: buildWhere(query),
      include: LEAD_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: 10_000,
    }),
  );

  const rows = [
    CSV_COLUMNS.map(([header]) => header).join(','),
    ...leads.map((lead) => CSV_COLUMNS.map(([, read]) => csvCell(read(lead))).join(',')),
  ];

  await recordAudit({
    action: 'lead.exported',
    entityType: 'Lead',
    after: { rows: leads.length, filters: query },
  });

  return { csv: `${rows.join('\r\n')}\r\n`, count: leads.length };
}

/**
 * Escape a CSV cell.
 *
 * The leading-character guard is the important part: a cell beginning with
 * `=`, `+`, `-` or `@` is executed as a formula when the file is opened in
 * Excel, so an attacker who can type into "company name" could otherwise ship a
 * payload to whoever exports the list. Prefixing with an apostrophe neutralises
 * it while still reading correctly in the spreadsheet.
 */
function csvCell(value) {
  if (value === null || value === undefined) return '';

  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;

  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// -----------------------------------------------------------------------------

async function requireLead(id) {
  const lead = await runAsSystem('load a lead', () =>
    prisma.lead.findFirst({ where: { id, deletedAt: null } }),
  );
  if (!lead) throw new NotFoundError('Lead');
  return lead;
}

export { STAGE_TRANSITIONS };
