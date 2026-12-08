import { ADMIN_RESOURCES } from '../config/admin-access.js';
import { env } from '../config/env.js';
import { TENANT_RESOURCES } from '../config/tenant-access.js';
import { createLogger } from '../lib/logger.js';
import { publish } from '../lib/notification-stream.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

const log = createLogger('people-notification');

/**
 * Telling one person that something happened to them (Phase 40.9).
 *
 * The event fan-out (`notification.service.js`) answers "who should hear about
 * this?" for things that happen to the business: a lead, a payment, a ticket.
 * This answers a narrower question: something happened to **this person**,
 * such as their role changed, their password was reset, or a lead was given to
 * them. They get an email and a line in their bell menu, and nobody else does.
 *
 * Like the fan-out, this never breaks the thing that called it. The change
 * already happened and is committed; a mail server being down is logged, not
 * thrown.
 */

export const ADMIN_SIGN_IN_URL = () => `${env.APP_PUBLIC_URL}/admin/login`;
export const MEMBER_SIGN_IN_URL = () => `${env.APP_PUBLIC_URL}/login`;
export const RESET_URL = (side) =>
  `${env.APP_PUBLIC_URL}${side === 'ADMIN' ? '/admin/forgot-password' : '/forgot-password'}`;

/**
 * "Leads: Delete leads", for a permission key, so an email says what changed in
 * words rather than `leads:delete`.
 *
 * @param {'ADMIN'|'TENANT'} side
 * @param {Iterable<string>} keys
 */
export function permissionLabels(side, keys) {
  const resources = side === 'ADMIN' ? ADMIN_RESOURCES : TENANT_RESOURCES;
  const labels = new Map();
  for (const resource of resources) {
    for (const action of resource.actions) labels.set(`${resource.key}:${action.key}`, `${resource.label}: ${action.label}`);
  }
  return [...keys].sort().map((key) => labels.get(key) ?? key);
}

/** The name of whoever is acting, for "Ravi Shah changed your role". */
export async function actorName() {
  const context = getContext();
  const actorId = context?.actorId;
  if (!actorId) return 'An administrator';
  try {
    const found = await runAsSystem('name the actor', async () => {
      const staff = await prisma.adminStaff.findUnique({
        where: { id: actorId },
        select: { firstName: true, lastName: true },
      });
      if (staff) return staff;
      return prisma.tenantUser.findUnique({ where: { id: actorId }, select: { firstName: true, lastName: true } });
    });
    return found ? `${found.firstName} ${found.lastName}`.trim() : 'An administrator';
  } catch {
    return 'An administrator';
  }
}

/**
 * @typedef {object} Message
 * @property {string} templateKey
 * @property {object} data            template variables; `firstName` is filled in
 * @property {string} title           the bell-menu line
 * @property {string} [body]
 * @property {string} [link]          an in-app path, e.g. `/admin/leads/…`
 * @property {'INFO'|'SUCCESS'|'WARNING'|'CRITICAL'} [level]
 * @property {string} [idempotencyKey]
 * @property {boolean} [inApp]        false for someone who can no longer sign in
 */

/**
 * Email and bell for one member of staff.
 * @param {string} staffId
 * @param {Message} message
 */
export async function notifyStaff(staffId, message) {
  try {
    const person = await runAsSystem('load staff to notify', () =>
      prisma.adminStaff.findUnique({
        where: { id: staffId },
        select: { id: true, email: true, firstName: true, deletedAt: true },
      }),
    );
    if (!person || person.deletedAt) return;
    await deliver({ adminStaffId: person.id, email: person.email, firstName: person.firstName }, message);
  } catch (error) {
    log.error({ err: error, staffId, templateKey: message.templateKey }, 'Could not notify a member of staff');
  }
}

/**
 * Email and bell for one member of a workspace.
 * @param {string} memberId
 * @param {Message} message
 */
export async function notifyMember(memberId, message) {
  try {
    const person = await runAsSystem('load member to notify', () =>
      prisma.tenantUser.findUnique({
        where: { id: memberId },
        select: { id: true, email: true, firstName: true, tenantId: true, tenant: { select: { name: true } } },
      }),
    );
    if (!person) return;
    await deliver(
      {
        tenantUserId: person.id,
        tenantId: person.tenantId,
        email: person.email,
        firstName: person.firstName,
        tenantName: person.tenant?.name,
      },
      message,
    );
  } catch (error) {
    log.error({ err: error, memberId, templateKey: message.templateKey }, 'Could not notify a workspace member');
  }
}

async function deliver(person, { templateKey, data = {}, title, body = null, link = null, level = 'INFO', idempotencyKey, inApp = true }) {
  if (inApp && title) {
    const row = {
      adminStaffId: person.adminStaffId ?? null,
      tenantUserId: person.tenantUserId ?? null,
      tenantId: person.tenantId ?? null,
      title,
      body,
      level,
      link,
      // Not part of any digest: it was emailed at once.
      digestedAt: new Date(),
    };
    await runAsSystem('create a personal notification', () => prisma.notification.create({ data: row }));
    publish(row.adminStaffId ? `admin:${row.adminStaffId}` : `tenant-user:${row.tenantUserId}`, {
      type: 'notification',
      event: templateKey,
      title,
      body,
      level,
      link,
      createdAt: new Date().toISOString(),
    });
  }

  if (person.email && templateKey) {
    await sendTemplatedEmail({
      templateKey,
      to: person.email,
      ...(person.tenantId ? { tenantId: person.tenantId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      data: { firstName: person.firstName, tenantName: person.tenantName, ...data },
    });
  }
}

/**
 * Phase 40.9: "your access has changed", with what they gained and lost in
 * words. Shared by a role change and a change to their own permissions.
 */
export async function tellMemberAccessChanged(memberId, roleName, was, now, signedOut) {
  const gained = [...now].filter((key) => !was.has(key));
  const lost = [...was].filter((key) => !now.has(key));
  if (!gained.length && !lost.length && !roleName) return;
  const member = await runAsSystem('name the workspace', () =>
    prisma.tenantUser.findUnique({ where: { id: memberId }, select: { tenant: { select: { name: true } } } }),
  );
  await notifyMember(memberId, {
    templateKey: 'account.access_changed',
    data: {
      placeName: member?.tenant?.name ?? 'your workspace',
      changedBy: await actorName(),
      signInUrl: MEMBER_SIGN_IN_URL(),
      roleNames: roleName,
      gained: permissionLabels('TENANT', gained),
      lost: permissionLabels('TENANT', lost),
      signedOut: Boolean(signedOut),
    },
    title: 'Your access has changed',
    body: `Role: ${roleName}. ${gained.length} added, ${lost.length} removed.`,
    link: '/app',
  });
}

/** Phase 40.9: the console twin of `tellMemberAccessChanged`. */
export async function tellStaffAccessChanged(staffId, roleNames, was, now, signedOut) {
  const gained = [...now].filter((key) => !was.has(key));
  const lost = [...was].filter((key) => !now.has(key));
  if (!gained.length && !lost.length) return;
  await notifyStaff(staffId, {
    templateKey: 'account.access_changed',
    data: {
      placeName: 'the admin console',
      changedBy: await actorName(),
      signInUrl: ADMIN_SIGN_IN_URL(),
      roleNames,
      gained: permissionLabels('ADMIN', gained),
      lost: permissionLabels('ADMIN', lost),
      signedOut: Boolean(signedOut),
    },
    title: 'Your access has changed',
    body: `Role: ${roleNames}. ${gained.length} added, ${lost.length} removed.`,
    link: '/admin/account',
  });
}
