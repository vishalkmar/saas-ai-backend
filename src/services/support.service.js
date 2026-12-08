import { env } from '../config/env.js';
import {
  activeDeadline,
  AUTO_CLOSE_AFTER_DAYS,
  slaDeadlines,
  SLA_TARGETS,
  slaState,
} from '../config/support-sla.js';
import { ConflictError, InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { emitEvent } from './notification.service.js';
import { actorName, notifyStaff } from './people-notification.service.js';
import { hasFeature } from './plan.service.js';

const log = createLogger('support');

/**
 * The support desk (modules 31.01–31.07).
 *
 * ## The lifecycle
 *
 * ```
 *            customer replies                     staff resolve
 *   OPEN ─────────────────────▶ IN_PROGRESS ──────────────────────▶ RESOLVED ──(7 days)──▶ CLOSED
 *    ▲  ◀──── customer replies ─── WAITING_ON_CUSTOMER ◀── staff ask ─┘   │
 *    └──────────────── customer replies (reopens) ───────────────────────┘
 * ```
 *
 * `CLOSED` is terminal: a closed ticket is a finished conversation, and a new
 * problem is a new ticket with its own SLA. Every transition goes through
 * `TRANSITIONS`, so a status cannot be reached by a route that forgot a rule.
 *
 * ## Two audiences, one thread
 *
 * Staff can reply publicly or leave an **internal note**. Notes are never
 * returned by a tenant-facing function — not filtered in the UI, absent from
 * the response — and they do not count as a first response, because the
 * customer has not been answered.
 *
 * ## Isolation
 *
 * `SupportTicket` is tenant-scoped; tenant functions read it inside the
 * caller's scope and so cannot reach another workspace's tickets. Staff
 * functions read across tenants deliberately, through `runAsSystem`, behind an
 * admin role check at the route. Messages have no tenant of their own and are
 * only ever reached through a ticket that has already been found.
 */

export const TRANSITIONS = Object.freeze({
  OPEN: ['IN_PROGRESS', 'WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED'],
  IN_PROGRESS: ['OPEN', 'WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED'],
  WAITING_ON_CUSTOMER: ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'],
  RESOLVED: ['OPEN', 'IN_PROGRESS', 'CLOSED'],
  CLOSED: [],
});

const STATUS_LABELS = {
  OPEN: 'Open',
  IN_PROGRESS: 'In progress',
  WAITING_ON_CUSTOMER: 'Waiting on you',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

/** Roles a ticket may be assigned to. */
const ASSIGNABLE_ROLES = ['SUPPORT_AGENT', 'SUPER_ADMIN'];

const MAX_BODY_IN_NOTIFICATION = 1000;

// =============================================================================
//  Tenant side (modules 31.01, 31.02, 31.05)
// =============================================================================

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.userId
 * @param {string} params.subject
 * @param {string} params.description
 * @param {'LOW'|'NORMAL'|'HIGH'|'URGENT'} params.priority
 * @param {string} [params.category]
 */
export async function raiseTicket({ tenantId, userId, subject, description, priority = 'NORMAL', category }) {
  const tier = (await hasFeature(tenantId, 'priority_support')) ? 'priority' : 'standard';
  const now = new Date();
  const deadlines = slaDeadlines(now, tier, priority);

  const ticket = await createWithNumber((number) =>
    prisma.supportTicket.create({
      data: {
        number,
        tenantId,
        raisedByUserId: userId ?? null,
        subject,
        description,
        category: category ?? null,
        priority,
        status: 'OPEN',
        slaTier: tier,
        // The same instant the deadlines were measured from, not the
        // database's own clock a few milliseconds later.
        createdAt: now,
        ...deadlines,
        slaDueAt: deadlines.firstResponseDueAt,
      },
      include: { tenant: { select: { name: true } } },
    }),
  );

  await recordAudit({
    action: 'support.ticket_raised',
    entityType: 'SupportTicket',
    entityId: ticket.id,
    tenantId,
    after: { number: ticket.number, priority, subject },
  });

  await emitEvent('support.ticket_raised', {
    ticketId: ticket.id,
    ticketNumber: ticket.number,
    subject,
    ticketSubject: subject,
    priority,
    tenantName: ticket.tenant.name,
    message: excerpt(description),
    ticketUrl: `${env.APP_PUBLIC_URL}/admin/tickets/${ticket.id}`,
    slaTier: tier,
    firstResponseDueAt: deadlines.firstResponseDueAt,
  }).catch((error) => log.error({ err: error }, 'Could not announce a new ticket'));

  log.info({ tenantId, ticket: ticket.number, priority, tier }, 'Ticket raised');
  return getTenantTicket(tenantId, ticket.id);
}

export async function listTenantTickets(tenantId, { status, limit = 50 } = {}) {
  const tickets = await prisma.supportTicket.findMany({
    where: { tenantId, ...(status ? { status } : {}) },
    orderBy: [{ updatedAt: 'desc' }],
    take: limit,
    include: { _count: { select: { messages: { where: { isInternalNote: false } } } } },
  });

  return tickets.map((ticket) => ({ ...summarise(ticket), replies: ticket._count.messages }));
}

/** One ticket and its public thread. Internal notes are not fetched at all. */
export async function getTenantTicket(tenantId, ticketId) {
  const ticket = await prisma.supportTicket.findFirst({
    where: { id: ticketId, tenantId },
    include: {
      messages: { where: { isInternalNote: false }, orderBy: { createdAt: 'asc' } },
      raisedBy: { select: { firstName: true, lastName: true, email: true } },
    },
  });
  if (!ticket) throw new NotFoundError('Ticket');

  const names = await authorNames(ticket.messages, { staffAs: 'first-name' });

  return {
    ...summarise(ticket),
    description: ticket.description,
    raisedBy: personName(ticket.raisedBy),
    messages: ticket.messages.map((m) => ({
      id: m.id,
      body: m.body,
      fromSupport: m.authorType === 'ADMIN_STAFF',
      author: names.get(m.authorId) ?? (m.authorType === 'ADMIN_STAFF' ? 'Support' : 'Your team'),
      createdAt: m.createdAt,
    })),
  };
}

/**
 * The customer answers. A ticket waiting on them, or one they thought was
 * resolved, goes back to OPEN and its clock runs again.
 */
export async function tenantReply({ tenantId, userId, ticketId, body }) {
  const ticket = await prisma.supportTicket.findFirst({ where: { id: ticketId, tenantId } });
  if (!ticket) throw new NotFoundError('Ticket');
  if (ticket.status === 'CLOSED') {
    throw new InvalidStateError('This ticket is closed. Raise a new one and mention this ticket’s number.', {
      number: ticket.number,
    });
  }

  const now = new Date();
  const next = ['WAITING_ON_CUSTOMER', 'RESOLVED'].includes(ticket.status) ? 'OPEN' : ticket.status;

  await runAsSystem('add a customer reply', () =>
    prisma.$transaction([
      prisma.supportTicketMessage.create({
        data: { ticketId: ticket.id, authorType: 'TENANT_USER', authorId: userId ?? null, body },
      }),
      prisma.supportTicket.update({ where: { id: ticket.id }, data: statusChange(ticket, next, now) }),
    ]),
  );

  await emitEvent('support.ticket_customer_replied', {
    ticketId: ticket.id,
    ticketNumber: ticket.number,
    subject: ticket.subject,
    reopened: ticket.status === 'RESOLVED',
  }).catch((error) => log.error({ err: error }, 'Could not announce a customer reply'));

  return getTenantTicket(tenantId, ticket.id);
}

/** The customer is satisfied and says so. */
export async function tenantClose({ tenantId, ticketId }) {
  const ticket = await prisma.supportTicket.findFirst({ where: { id: ticketId, tenantId } });
  if (!ticket) throw new NotFoundError('Ticket');
  if (ticket.status === 'CLOSED') return getTenantTicket(tenantId, ticket.id);

  await prisma.supportTicket.update({
    where: { id: ticket.id },
    data: statusChange(ticket, 'CLOSED', new Date()),
  });
  return getTenantTicket(tenantId, ticket.id);
}

// =============================================================================
//  Staff side (modules 31.04, 31.07)
// =============================================================================

/**
 * The queue. Breached and soonest-due first: the order is the triage.
 *
 * @param {object} filters
 * @param {string} [filters.status]   a status, or `active` (everything not resolved or closed)
 * @param {string} [filters.priority]
 * @param {string} [filters.assignee] `me`, `unassigned` or a staff id
 * @param {string} [filters.tenantId]
 * @param {boolean} [filters.breached]
 * @param {string} staffId           who is asking, for `me`
 */
export async function listQueue(
  { status = 'active', priority, assignee, tenantId, breached, limit = 100 } = {},
  staffId,
) {
  const now = new Date();

  const where = {
    ...(status === 'active' ? { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER'] } } : {}),
    ...(status && status !== 'active' && status !== 'all' ? { status } : {}),
    ...(priority ? { priority } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(assignee === 'me' ? { assignedToId: staffId } : {}),
    ...(assignee === 'unassigned' ? { assignedToId: null } : {}),
    ...(assignee && !['me', 'unassigned'].includes(assignee) ? { assignedToId: assignee } : {}),
    ...(breached ? { slaDueAt: { lt: now } } : {}),
  };

  const [tickets, counts, breachedCount] = await runAsSystem('read the support queue', () =>
    Promise.all([
      prisma.supportTicket.findMany({
        where,
        // Postgres puts NULLs last ascending, so paused and finished tickets
        // fall below everything with a running clock.
        orderBy: [{ slaDueAt: 'asc' }, { createdAt: 'asc' }],
        take: limit,
        include: {
          tenant: { select: { id: true, name: true } },
          assignedTo: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      prisma.supportTicket.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.supportTicket.count({
        where: { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER'] }, slaDueAt: { lt: now } },
      }),
    ]),
  );

  return {
    tickets: tickets.map((t) => ({
      ...summarise(t, now),
      tenant: t.tenant,
      assignedTo: t.assignedTo ? { id: t.assignedTo.id, name: personName(t.assignedTo) } : null,
    })),
    summary: {
      byStatus: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      breached: breachedCount,
    },
  };
}

/** Everything about one ticket, internal notes included. */
export async function getTicketForStaff(ticketId) {
  const ticket = await runAsSystem('read a ticket for staff', () =>
    prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        tenant: { select: { id: true, name: true, slug: true } },
        raisedBy: { select: { firstName: true, lastName: true, email: true } },
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    }),
  );
  if (!ticket) throw new NotFoundError('Ticket');

  const names = await authorNames(ticket.messages, { staffAs: 'full-name' });

  return {
    ...summarise(ticket),
    description: ticket.description,
    tenant: ticket.tenant,
    raisedBy: ticket.raisedBy ? { name: personName(ticket.raisedBy), email: ticket.raisedBy.email } : null,
    assignedTo: ticket.assignedTo ? { id: ticket.assignedTo.id, name: personName(ticket.assignedTo) } : null,
    targets: SLA_TARGETS[ticket.slaTier]?.[ticket.priority] ?? null,
    messages: ticket.messages.map((m) => ({
      id: m.id,
      body: m.body,
      internal: m.isInternalNote,
      authorType: m.authorType,
      author: names.get(m.authorId) ?? (m.authorType === 'ADMIN_STAFF' ? 'Staff' : 'Customer'),
      createdAt: m.createdAt,
    })),
  };
}

/**
 * Staff reply, publicly or as an internal note, optionally moving the status.
 *
 * A public reply is the first response if there has not been one, moves an
 * OPEN ticket to IN_PROGRESS unless another status is asked for, and tells the
 * customer by email and in-app.
 */
export async function staffReply({ ticketId, staff, body, internal = false, status }) {
  const ticket = await requireTicket(ticketId);
  if (ticket.status === 'CLOSED') throw new InvalidStateError('This ticket is closed.');

  const now = new Date();
  let next = status ?? ticket.status;
  if (!internal && !status && ticket.status === 'OPEN') next = 'IN_PROGRESS';
  assertTransition(ticket.status, next);

  const data = statusChange(ticket, next, now);
  if (!internal && !ticket.firstResponseAt) {
    data.firstResponseAt = now;
    data.slaDueAt = activeDeadline({ ...ticket, ...data });
  }

  await runAsSystem('add a staff reply', () =>
    prisma.$transaction([
      prisma.supportTicketMessage.create({
        data: {
          ticketId: ticket.id,
          authorType: 'ADMIN_STAFF',
          authorId: staff.id,
          body,
          isInternalNote: internal,
        },
      }),
      prisma.supportTicket.update({ where: { id: ticket.id }, data }),
    ]),
  );

  if (next !== ticket.status) {
    await recordAudit({
      action: 'support.ticket_status_changed',
      entityType: 'SupportTicket',
      entityId: ticket.id,
      tenantId: ticket.tenantId,
      before: { status: ticket.status },
      after: { status: next },
    });
  }

  if (!internal) {
    await emitEvent(
      'support.ticket_updated',
      {
        ticketId: ticket.id,
        ticketNumber: ticket.number,
        subject: ticket.subject,
        ticketSubject: ticket.subject,
        ticketStatus: STATUS_LABELS[next],
        authorName: staff.firstName ? `${staff.firstName} from Support` : 'Support',
        message: excerpt(body),
        ticketUrl: `${env.APP_PUBLIC_URL}/app/support/${ticket.id}`,
      },
      { tenantId: ticket.tenantId },
    ).catch((error) => log.error({ err: error }, 'Could not tell a customer about a reply'));
  }

  return getTicketForStaff(ticket.id);
}

/**
 * Change status, priority, category or owner.
 *
 * A priority change re-sets the deadlines as if the ticket had been raised at
 * the new priority, keeping any time already added for waiting on the
 * customer — a ticket upgraded to URGENT should be due like an URGENT one.
 */
export async function updateTicket({ ticketId, patch }) {
  const ticket = await requireTicket(ticketId);
  const reassigning = patch.assignedToId !== undefined && patch.assignedToId !== ticket.assignedToId;
  // Checked before anything is built, so a bad assignee changes nothing.
  if (reassigning && patch.assignedToId !== null) await requireAssignable(patch.assignedToId);

  const now = new Date();
  const data = {};

  if (patch.status && patch.status !== ticket.status) {
    assertTransition(ticket.status, patch.status);
    Object.assign(data, statusChange(ticket, patch.status, now));
  }

  if (patch.priority && patch.priority !== ticket.priority) {
    const old = slaDeadlines(ticket.createdAt, ticket.slaTier, ticket.priority);
    const fresh = slaDeadlines(ticket.createdAt, ticket.slaTier, patch.priority);
    const pausedFor =
      (ticket.resolutionDueAt?.getTime() ?? old.resolutionDueAt.getTime()) - old.resolutionDueAt.getTime();

    data.priority = patch.priority;
    if (!ticket.firstResponseAt) data.firstResponseDueAt = fresh.firstResponseDueAt;
    data.resolutionDueAt = new Date(fresh.resolutionDueAt.getTime() + Math.max(0, pausedFor));
  }

  if (patch.category !== undefined) data.category = patch.category;

  if (reassigning) data.assignedToId = patch.assignedToId;

  if (Object.keys(data).length === 0) return getTicketForStaff(ticket.id);

  data.slaDueAt = activeDeadline({ ...ticket, ...data });

  await runAsSystem('update a ticket', () => prisma.supportTicket.update({ where: { id: ticket.id }, data }));

  await recordAudit({
    action:
      data.assignedToId !== undefined && Object.keys(patch).length === 1
        ? 'support.ticket_assigned'
        : 'support.ticket_updated',
    entityType: 'SupportTicket',
    entityId: ticket.id,
    tenantId: ticket.tenantId,
    before: {
      status: ticket.status,
      priority: ticket.priority,
      assignedToId: ticket.assignedToId,
      category: ticket.category,
    },
    after: patch,
  });

  const fresh = await getTicketForStaff(ticket.id);
  // Phase 40.9: whoever it was given to hears about it, unless they took it themselves.
  const actorId = getContext()?.actorId;
  if (reassigning && patch.assignedToId && patch.assignedToId !== actorId) {
    await notifyStaff(patch.assignedToId, {
      templateKey: 'support.ticket_assigned',
      data: {
        assignedBy: await actorName(),
        ticketNumber: fresh.number,
        ticketSubject: fresh.subject,
        priority: fresh.priority,
        tenantName: fresh.tenant?.name ?? '',
        ticketUrl: `${env.APP_PUBLIC_URL}/admin/tickets/${ticket.id}`,
      },
      title: `Ticket ${fresh.number} is yours`,
      body: fresh.subject,
      link: `/admin/tickets/${ticket.id}`,
      level: fresh.priority === 'URGENT' ? 'WARNING' : 'INFO',
    });
  }
  return fresh;
}

/** Staff a ticket can be given to. */
export async function listAssignees() {
  const staff = await runAsSystem('list support staff', () =>
    prisma.adminStaff.findMany({
      where: { role: { in: ASSIGNABLE_ROLES }, status: 'ACTIVE' },
      select: { id: true, firstName: true, lastName: true, role: true },
      orderBy: { firstName: 'asc' },
    }),
  );
  return staff.map((s) => ({ id: s.id, name: personName(s), role: s.role }));
}

// =============================================================================
//  The clock (module 31.03)
// =============================================================================

/**
 * Raise breaches, once each, and close resolved tickets nobody reopened.
 *
 * A breach is announced once per ticket per clock: the first-response breach
 * and the resolution breach are different failures and each deserves a line,
 * but the same one every five minutes is noise that trains people to ignore it.
 */
export async function runSupportSweep({ now = new Date() } = {}) {
  const overdue = await runAsSystem('find breached tickets', () =>
    prisma.supportTicket.findMany({
      where: { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER'] }, slaDueAt: { lt: now } },
      include: { tenant: { select: { name: true } } },
    }),
  );

  let breaches = 0;
  for (const ticket of overdue) {
    const phase = ticket.firstResponseAt ? 'resolution' : 'first_response';
    const dedupeKey = `${ticket.id}:${phase}`;

    const already = await runAsSystem('check for a breach notice', () =>
      prisma.notificationEvent.findFirst({
        where: { type: 'support.sla_breached', payload: { path: ['dedupeKey'], equals: dedupeKey } },
        select: { id: true },
      }),
    );
    if (already) continue;

    await emitEvent('support.sla_breached', {
      dedupeKey,
      ticketId: ticket.id,
      ticketNumber: ticket.number,
      subject: ticket.subject,
      tenantName: ticket.tenant.name,
      priority: ticket.priority,
      phase,
      dueAt: ticket.slaDueAt,
    });
    breaches += 1;
  }

  const closeBefore = new Date(now.getTime() - AUTO_CLOSE_AFTER_DAYS * 86_400_000);
  const closed = await runAsSystem('auto-close resolved tickets', () =>
    prisma.supportTicket.updateMany({
      where: { status: 'RESOLVED', resolvedAt: { lt: closeBefore } },
      data: { status: 'CLOSED', closedAt: now, slaDueAt: null },
    }),
  );

  return { examined: overdue.length, breaches, autoClosed: closed.count };
}

// =============================================================================

/**
 * The fields that change with a status, kept in one place so every route that
 * moves a ticket moves its clocks the same way.
 */
export function statusChange(ticket, next, now) {
  const data = { status: next };
  if (next === ticket.status) return { ...data, slaDueAt: activeDeadline(ticket) };

  // Leaving a pause: the resolution deadline moves by however long we waited.
  if (ticket.slaPausedAt && next !== 'WAITING_ON_CUSTOMER') {
    const waited = now.getTime() - ticket.slaPausedAt.getTime();
    data.slaPausedAt = null;
    if (ticket.resolutionDueAt) data.resolutionDueAt = new Date(ticket.resolutionDueAt.getTime() + waited);
  }

  if (next === 'WAITING_ON_CUSTOMER') data.slaPausedAt = now;
  if (next === 'RESOLVED') data.resolvedAt = now;
  if (next === 'CLOSED') data.closedAt = now;
  if (ticket.status === 'RESOLVED' && next !== 'CLOSED') data.resolvedAt = null;

  data.slaDueAt = activeDeadline({ ...ticket, ...data });
  return data;
}

function assertTransition(from, to) {
  if (from === to) return;
  if (!TRANSITIONS[from]?.includes(to)) {
    throw new InvalidStateError(
      `A ${STATUS_LABELS[from].toLowerCase()} ticket cannot become ${STATUS_LABELS[to].toLowerCase()}.`,
      {
        from,
        to,
      },
    );
  }
}

async function requireTicket(ticketId) {
  const ticket = await runAsSystem('load a ticket', () =>
    prisma.supportTicket.findUnique({ where: { id: ticketId } }),
  );
  if (!ticket) throw new NotFoundError('Ticket');
  return ticket;
}

async function requireAssignable(staffId) {
  const staff = await runAsSystem('check an assignee', () =>
    prisma.adminStaff.findFirst({ where: { id: staffId, status: 'ACTIVE' }, select: { role: true } }),
  );
  if (!staff || !ASSIGNABLE_ROLES.includes(staff.role)) {
    throw new ValidationError(
      [
        {
          field: 'assignedToId',
          message: 'Tickets can be assigned to active support agents and super admins only.',
        },
      ],
      'That person cannot own a ticket.',
    );
  }
}

/**
 * `TCK-0001`, by the same pattern as invoices: count, try, and let the unique
 * index decide a race.
 */
async function createWithNumber(insert) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const count = await runAsSystem('count tickets', () => prisma.supportTicket.count());
    const number = `TCK-${String(count + 1 + attempt).padStart(4, '0')}`;
    try {
      return await insert(number);
    } catch (error) {
      if (error.code === 'P2002') continue;
      throw error;
    }
  }
  throw new ConflictError('Could not allocate a ticket number. Try again.');
}

function summarise(ticket, now = new Date()) {
  const sla = slaState(ticket, now);
  return {
    id: ticket.id,
    number: ticket.number,
    subject: ticket.subject,
    category: ticket.category,
    priority: ticket.priority,
    status: ticket.status,
    statusLabel: STATUS_LABELS[ticket.status],
    slaTier: ticket.slaTier,
    sla: { ...sla, firstResponseDueAt: ticket.firstResponseDueAt, resolutionDueAt: ticket.resolutionDueAt },
    firstResponseAt: ticket.firstResponseAt,
    resolvedAt: ticket.resolvedAt,
    closedAt: ticket.closedAt,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

/**
 * Display names for a thread. Customers see a staff member's first name only;
 * staff see full names.
 */
async function authorNames(messages, { staffAs }) {
  const staffIds = [
    ...new Set(messages.filter((m) => m.authorType === 'ADMIN_STAFF' && m.authorId).map((m) => m.authorId)),
  ];
  const userIds = [
    ...new Set(messages.filter((m) => m.authorType === 'TENANT_USER' && m.authorId).map((m) => m.authorId)),
  ];

  const [staff, users] = await runAsSystem('name ticket authors', () =>
    Promise.all([
      prisma.adminStaff.findMany({
        where: { id: { in: staffIds } },
        select: { id: true, firstName: true, lastName: true },
      }),
      prisma.tenantUser.findMany({
        where: { id: { in: userIds } },
        select: { id: true, firstName: true, lastName: true, email: true },
      }),
    ]),
  );

  const names = new Map();
  for (const s of staff) {
    names.set(s.id, staffAs === 'first-name' ? `${s.firstName ?? 'Support'} (Support)` : personName(s));
  }
  for (const u of users) names.set(u.id, personName(u));
  return names;
}

function personName(person) {
  if (!person) return null;
  return [person.firstName, person.lastName].filter(Boolean).join(' ') || person.email || null;
}

function excerpt(text) {
  const clean = String(text ?? '').trim();
  return clean.length > MAX_BODY_IN_NOTIFICATION ? `${clean.slice(0, MAX_BODY_IN_NOTIFICATION - 1)}…` : clean;
}
