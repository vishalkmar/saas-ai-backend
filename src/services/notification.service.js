import { CHANNELS, EVENTS, isKnownEvent } from '../config/events.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { publish } from '../lib/notification-stream.js';
import { HELD_ROLES_SELECT, permissionsOf } from './admin-access.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { MEMBER_ACCESS_SELECT, permissionsOfMember } from './tenant-access.service.js';
import { queueWebhookDeliveries } from './webhook.service.js';

const log = createLogger('notification');

/**
 * Event fan-out (modules 11.02, 11.03).
 *
 * ## Emitting is not sending
 *
 * A caller says what happened — `emitEvent('contract.signed', {...})` — and
 * nothing more. This decides who hears about it and through which channels,
 * which means the routing can change without touching the twenty places that
 * emit.
 *
 * ## Emitting must never break the thing that emitted
 *
 * A contract is signed, an invoice is paid, a workspace is activated: the
 * business action already happened and is already committed. If the
 * notification fan-out throws, the correct outcome is a logged error and a
 * successful request — not a rolled-back signature because a webhook endpoint
 * was down.
 *
 * So `emitEvent` catches everything, per channel. A failing webhook does not
 * stop the in-app notification; a failing email does not stop the webhook.
 */

/**
 * @param {string} type   a key from `src/config/events.js`
 * @param {object} payload
 * @param {object} [options]
 * @param {string} [options.tenantId]  required for TENANT and BOTH events
 * @param {{type: string, id?: string}} [options.actor]
 * @returns {Promise<{eventId: string|null, inApp: number, emails: number, webhooks: number}>}
 */
export async function emitEvent(type, payload = {}, { tenantId = null, actor } = {}) {
  const definition = EVENTS[type];

  if (!definition) {
    // Loud, and not thrown. An unknown event key is a bug worth fixing, not a
    // reason to fail the payment that triggered it.
    log.error({ type }, 'Unknown event type — nothing was notified');
    return { eventId: null, inApp: 0, emails: 0, webhooks: 0 };
  }

  if (definition.scope !== 'ADMIN' && !tenantId) {
    log.error({ type }, 'A tenant-scoped event was emitted without a tenantId');
    return { eventId: null, inApp: 0, emails: 0, webhooks: 0 };
  }

  /*
   * The event row is written first and unconditionally.
   *
   * It is the record that this happened, independent of whether anybody was
   * successfully told. Writing it after a successful fan-out would mean the
   * events we most want to investigate — the ones where delivery failed — are
   * the ones with no row.
   */
  const event = await runAsSystem('record a notification event', () =>
    prisma.notificationEvent.create({
      data: {
        type,
        scope: definition.scope,
        tenantId,
        actorType: actor?.type ?? 'SYSTEM',
        actorId: actor?.id ?? null,
        payload,
      },
    }),
  );

  const result = { eventId: event.id, inApp: 0, emails: 0, webhooks: 0 };

  for (const [channel, run] of [
    ['IN_APP', () => fanOutInApp(event, definition, payload, tenantId)],
    ['EMAIL', () => fanOutEmail(event, definition, payload, tenantId)],
    ['WEBHOOK', () => fanOutWebhook(event, definition, payload, tenantId)],
  ]) {
    if (!definition.channels.includes(channel)) continue;

    try {
      const count = await run();
      if (channel === 'IN_APP') result.inApp = count;
      else if (channel === 'EMAIL') result.emails = count;
      else result.webhooks = count;
    } catch (error) {
      // Per channel, so one failure does not silence the others.
      log.error({ err: error, type, channel }, 'Notification fan-out failed for one channel');
    }
  }

  log.debug({ type, ...result }, 'Event emitted');
  return result;
}

// =============================================================================
//  In-app (module 11.03)
// =============================================================================

async function fanOutInApp(event, definition, payload, tenantId) {
  const rows = [];

  if (definition.scope === 'ADMIN' || definition.scope === 'BOTH') {
    for (const staff of await adminRecipients(event.type)) {
      rows.push({
        eventId: event.id,
        adminStaffId: staff.id,
        tenantId,
        title: definition.title(payload, 'ADMIN'),
        body: definition.body?.(payload, 'ADMIN') ?? null,
        level: definition.level,
        link: definition.link?.(payload, 'ADMIN') ?? null,
        // Only a digestible event is a candidate for batching; everything else
        // is left null so the digest sweep cannot pick it up.
        digestedAt: definition.digestible ? null : new Date(),
      });
    }
  }

  if ((definition.scope === 'TENANT' || definition.scope === 'BOTH') && tenantId) {
    for (const user of await tenantRecipients(tenantId, event.type)) {
      rows.push({
        eventId: event.id,
        tenantUserId: user.id,
        tenantId,
        title: definition.title(payload, 'TENANT'),
        body: definition.body?.(payload, 'TENANT') ?? null,
        level: definition.level,
        link: definition.link?.(payload, 'TENANT') ?? null,
        digestedAt: definition.digestible ? null : new Date(),
      });
    }
  }

  if (rows.length === 0) return 0;

  await runAsSystem('create in-app notifications', () => prisma.notification.createMany({ data: rows }));

  /*
   * Push to anyone currently watching. Best-effort by design: a browser that is
   * not connected simply sees the notification on its next poll or page load,
   * because the row is already in the database. The stream is an optimisation,
   * never the source of truth.
   */
  for (const row of rows) {
    publish(row.adminStaffId ? `admin:${row.adminStaffId}` : `tenant-user:${row.tenantUserId}`, {
      type: 'notification',
      event: event.type,
      title: row.title,
      body: row.body,
      level: row.level,
      link: row.link,
      createdAt: new Date().toISOString(),
    });
  }

  return rows.length;
}

// =============================================================================
//  Email
// =============================================================================

/**
 * Email is **delegated entirely to Phase 10**.
 *
 * That pipeline already owns suppression, idempotency, retries and the log.
 * Re-implementing any of it here would mean two places that can disagree about
 * whether somebody unsubscribed.
 *
 * A digestible event sends no email now — the digest job collects it later.
 * What is deferred is the interruption, not the information: the in-app
 * notification appeared immediately.
 */
async function fanOutEmail(event, definition, payload, tenantId) {
  if (definition.digestible) return 0;

  const templateKey = EVENT_EMAIL_TEMPLATE[event.type];
  if (!templateKey) return 0;

  let sent = 0;

  if (definition.scope === 'ADMIN' || definition.scope === 'BOTH') {
    for (const staff of await adminRecipients(event.type, 'EMAIL')) {
      await sendTemplatedEmail({
        templateKey,
        to: staff.email,
        // One per recipient per event: a retried emit finds the existing row.
        idempotencyKey: `event:${event.id}:${staff.email}`,
        data: payload,
      });
      sent += 1;
    }
  }

  if ((definition.scope === 'TENANT' || definition.scope === 'BOTH') && tenantId) {
    for (const user of await tenantRecipients(tenantId, event.type, 'EMAIL')) {
      await sendTemplatedEmail({
        templateKey,
        to: user.email,
        tenantId,
        idempotencyKey: `event:${event.id}:${user.email}`,
        data: payload,
      });
      sent += 1;
    }
  }

  return sent;
}

/**
 * Events whose email is sent **by the fan-out**.
 *
 * Deliberately short. Most emails in this system are sent by the service that
 * owns the action — a payment receipt comes from `settleInvoice`, which knows
 * the invoice — and duplicating that here would send two.
 *
 * The entries below are events with no such owner: nobody else was going to
 * email about them.
 */
const EVENT_EMAIL_TEMPLATE = {
  // `lead.submitted` is emailed by lead-notification.service.js, which picks
  // the owner or the people who work leads; mapping it here as well sent the
  // Sales team two copies of every new lead (fixed in Phase 40.9).
  'support.ticket_raised': 'support.ticket_raised_internal',
  'support.ticket_updated': 'support.ticket_update',
  'usage.quota_warning': 'usage.quota_warning',
  'usage.alarm': 'usage.alarm',
};

// =============================================================================
//  Webhooks (module 11.08)
// =============================================================================

async function fanOutWebhook(event, definition, payload, tenantId) {
  // ADMIN-scoped events never leave the building. A tenant webhook subscribed
  // to one would receive other companies' business.
  if (definition.scope === 'ADMIN' || !tenantId) return 0;

  return queueWebhookDeliveries({
    tenantId,
    eventId: event.id,
    eventType: event.type,
    payload,
  });
}

// =============================================================================
//  Who gets told
// =============================================================================

/**
 * Which staff hear about an admin event.
 *
 * Everyone active, minus anyone who turned this event off. Role-based routing
 * was considered and rejected for now: "only Finance sees payment events"
 * sounds tidy and means a Support agent cannot answer "did my payment go
 * through" without asking someone. Preferences let individuals opt out, which
 * is the same outcome by consent rather than by decree.
 */
/**
 * Phase 40.9: who is told about an event is who may see what it is about. A
 * new lead goes to people who can open leads, a failed payment to people who
 * can open invoices — not to everybody on the staff. The same permission the
 * page needs, so the link in the notification always opens.
 */
const ADMIN_PERMISSION_OF_EVENT = {
  'lead.submitted': 'leads:read',
  'contract.sent': 'contracts:read',
  'contract.signed': 'contracts:read',
  'tenant.activated': 'customers:read',
  'tenant.signed_up': 'customers:read',
  'usage.quota_requested': 'customers:read',
  'tenant.suspended': 'customers:read',
  'billing.payment_succeeded': 'invoices:read',
  'billing.payment_failed': 'invoices:read',
  'billing.invoice_overdue': 'invoices:read',
  'subscription.plan_changed': 'subscriptions:read',
  'subscription.expiring': 'subscriptions:read',
  'subscription.cancelled': 'subscriptions:read',
  'usage.quota_exceeded': 'usage:read',
  'usage.margin_low': 'usage:read',
  'usage.storage_drift': 'usage:read',
  'support.ticket_raised': 'tickets:read',
  'support.ticket_customer_replied': 'tickets:read',
  'support.sla_breached': 'tickets:read',
};

const TENANT_PERMISSION_OF_EVENT = {
  'tenant.activated': 'workspace:read',
  'tenant.suspended': 'workspace:read',
  'billing.payment_succeeded': 'billing:read',
  'billing.payment_failed': 'billing:read',
  'billing.invoice_overdue': 'billing:read',
  'subscription.plan_changed': 'billing:read',
  'subscription.expiring': 'billing:read',
  'usage.quota_warning': 'workspace:read',
  'usage.alarm': 'workspace:read',
  'usage.quota_request_decided': 'workspace:read',
  'usage.quota_exceeded': 'workspace:read',
  'support.ticket_updated': 'support:read',
  'agent.training_completed': 'agents:read',
  'agent.training_failed': 'agents:read',
  'report.completed': 'reports:read',
  'report.failed': 'reports:read',
  'voice.transfer_requested': 'inbox:read',
};

/** The permission an event's audience needs on each side; exported for tests. */
export const audiencePermission = (eventType, side) =>
  (side === 'ADMIN' ? ADMIN_PERMISSION_OF_EVENT : TENANT_PERMISSION_OF_EVENT)[eventType] ?? null;

async function adminRecipients(eventType, channel = 'IN_APP') {
  const needed = audiencePermission(eventType, 'ADMIN');
  const staff = await runAsSystem('find staff to notify', () =>
    prisma.adminStaff.findMany({
      where: { status: 'ACTIVE', deletedAt: null },
      select: { id: true, email: true, ...HELD_ROLES_SELECT },
    }),
  );

  const allowed = [];
  for (const person of staff) {
    if (needed && !(await permissionsOf(person)).has(needed)) continue;
    if (await isChannelEnabled({ adminStaffId: person.id }, eventType, channel)) {
      allowed.push(person);
    }
  }
  return allowed;
}

/**
 * Which of a tenant's people hear about a tenant event.
 *
 * All active members, minus opt-outs. A workspace is small and its events are
 * about the workspace — narrowing by role here would mean an Editor never
 * learning that training failed on the agent they are building.
 */
async function tenantRecipients(tenantId, eventType, channel = 'IN_APP') {
  const needed = audiencePermission(eventType, 'TENANT');
  const users = await runAsSystem('find tenant users to notify', () =>
    prisma.tenantUser.findMany({
      where: { tenantId, status: 'ACTIVE', deletedAt: null },
      select: { ...MEMBER_ACCESS_SELECT, email: true },
    }),
  );

  const allowed = [];
  for (const user of users) {
    if (needed && !permissionsOfMember(user).has(needed)) continue;
    if (await isChannelEnabled({ tenantUserId: user.id }, eventType, channel)) {
      allowed.push(user);
    }
  }
  return allowed;
}

/**
 * Personal override → system default → the code registry.
 *
 * Three levels, checked in that order, and the registry is the floor: an event
 * that does not list a channel is never delivered on it, whatever a preference
 * row says. Otherwise an admin could enable `WEBHOOK` on an ADMIN-scoped event
 * and start posting internal business to a customer's endpoint.
 */
export async function isChannelEnabled(subject, eventType, channel) {
  const definition = EVENTS[eventType];
  if (!definition?.channels.includes(channel)) return false;

  const where = {
    tenantUserId: subject.tenantUserId ?? null,
    adminStaffId: subject.adminStaffId ?? null,
    channel,
  };

  const [personal, personalAll, systemDefault, systemAll] = await runAsSystem(
    'resolve a notification preference',
    () =>
      Promise.all([
        prisma.notificationPreference.findFirst({ where: { ...where, eventType } }),
        prisma.notificationPreference.findFirst({ where: { ...where, eventType: '*' } }),
        prisma.notificationPreference.findFirst({
          where: { tenantUserId: null, adminStaffId: null, eventType, channel },
        }),
        prisma.notificationPreference.findFirst({
          where: { tenantUserId: null, adminStaffId: null, eventType: '*', channel },
        }),
      ]),
  );

  const resolved = personal ?? personalAll ?? systemDefault ?? systemAll;
  return resolved ? resolved.enabled : true;
}

/**
 * Turn a channel on or off, for one person or system-wide.
 *
 * @param {object} params
 * @param {string} [params.tenantUserId]
 * @param {string} [params.adminStaffId]  omit both for the system default
 * @param {string} params.eventType       an event key, or `*`
 * @param {string} params.channel
 * @param {boolean} params.enabled
 */
export async function setPreference({
  tenantUserId = null,
  adminStaffId = null,
  eventType,
  channel,
  enabled,
}) {
  if (!CHANNELS.includes(channel)) throw new Error(`Unknown channel: ${channel}`);
  if (eventType !== '*' && !isKnownEvent(eventType)) {
    throw new Error(`Unknown event type: ${eventType}`);
  }

  /*
   * `findFirst` then create-or-update, rather than `upsert`.
   *
   * The compound unique includes two nullable columns, and Prisma refuses to
   * target a unique index with a null in it — `upsert` throws
   * "Argument `tenantUserId` must not be null" on exactly the case that matters
   * most, the system default. Postgres would not have enforced it either:
   * `NULL` is distinct from `NULL` in a unique index, so two system rows for
   * the same event and channel could coexist regardless.
   *
   * A duplicate here is benign — every read goes through `findFirst`, so the
   * resolver picks one and both say the same thing. The alternative, a sentinel
   * value standing in for "nobody", trades a real foreign key for a magic
   * string and is worse.
   */
  return runAsSystem('save a notification preference', async () => {
    const existing = await prisma.notificationPreference.findFirst({
      where: { tenantUserId, adminStaffId, eventType, channel },
    });

    if (existing) {
      return prisma.notificationPreference.update({
        where: { id: existing.id },
        data: { enabled },
      });
    }

    return prisma.notificationPreference.create({
      data: { tenantUserId, adminStaffId, eventType, channel, enabled },
    });
  });
}

/**
 * The full event × channel matrix, with what is currently resolved.
 *
 * Powers both the admin Notification Center and the tenant preferences screen —
 * one shape, because they are the same question asked about different subjects.
 */
export async function getPreferenceMatrix(subject = {}) {
  const rows = await runAsSystem('load notification preferences', () =>
    prisma.notificationPreference.findMany({
      where: {
        OR: [
          { tenantUserId: subject.tenantUserId ?? null, adminStaffId: subject.adminStaffId ?? null },
          { tenantUserId: null, adminStaffId: null },
        ],
      },
    }),
  );

  const byKey = new Map(
    rows.map((r) => [`${r.tenantUserId ?? r.adminStaffId ?? 'system'}:${r.eventType}:${r.channel}`, r]),
  );
  const isSystem = !subject.tenantUserId && !subject.adminStaffId;
  const self = subject.tenantUserId ?? subject.adminStaffId ?? 'system';

  return Object.entries(EVENTS).map(([type, definition]) => ({
    type,
    scope: definition.scope,
    level: definition.level,
    description: definition.description,
    digestible: definition.digestible,
    channels: CHANNELS.map((channel) => {
      const available = definition.channels.includes(channel);
      const personal = byKey.get(`${self}:${type}:${channel}`);
      const system = byKey.get(`system:${type}:${channel}`);
      const source = personal ? 'personal' : system ? 'system' : 'default';

      return {
        channel,
        available,
        enabled: available && (personal?.enabled ?? system?.enabled ?? true),
        source: available ? (isSystem ? (system ? 'system' : 'default') : source) : 'unavailable',
      };
    }),
  }));
}

// =============================================================================
//  Reading the inbox
// =============================================================================

/** @param {{tenantUserId?: string, adminStaffId?: string}} subject */
export async function listNotifications(subject, { unreadOnly = false, limit = 50, before } = {}) {
  const where = {
    ...(subject.tenantUserId ? { tenantUserId: subject.tenantUserId } : {}),
    ...(subject.adminStaffId ? { adminStaffId: subject.adminStaffId } : {}),
    ...(unreadOnly ? { readAt: null } : {}),
    ...(before ? { createdAt: { lt: before } } : {}),
  };

  const [data, unread] = await runAsSystem('list notifications', () =>
    Promise.all([
      prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit }),
      prisma.notification.count({
        where: {
          ...(subject.tenantUserId ? { tenantUserId: subject.tenantUserId } : {}),
          ...(subject.adminStaffId ? { adminStaffId: subject.adminStaffId } : {}),
          readAt: null,
        },
      }),
    ]),
  );

  return { data, unread };
}

/**
 * Mark as read.
 *
 * Scoped to the subject in the `where`, not checked afterwards: an id belonging
 * to somebody else simply matches nothing, so there is no way to mark another
 * person's notification read by guessing.
 */
export async function markRead(subject, ids) {
  const { count } = await runAsSystem('mark notifications read', () =>
    prisma.notification.updateMany({
      where: {
        id: { in: ids },
        ...(subject.tenantUserId ? { tenantUserId: subject.tenantUserId } : {}),
        ...(subject.adminStaffId ? { adminStaffId: subject.adminStaffId } : {}),
        readAt: null,
      },
      data: { readAt: new Date() },
    }),
  );
  return { marked: count };
}

export async function markAllRead(subject) {
  const { count } = await runAsSystem('mark every notification read', () =>
    prisma.notification.updateMany({
      where: {
        ...(subject.tenantUserId ? { tenantUserId: subject.tenantUserId } : {}),
        ...(subject.adminStaffId ? { adminStaffId: subject.adminStaffId } : {}),
        readAt: null,
      },
      data: { readAt: new Date() },
    }),
  );
  return { marked: count };
}

export { EVENT_EMAIL_TEMPLATE };
