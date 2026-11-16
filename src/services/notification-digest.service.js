import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

const log = createLogger('notification-digest');

/**
 * Batching low-priority notifications (module 11.09).
 *
 * ## What a digest is for
 *
 * Some events matter and should interrupt: a failed payment, a suspended
 * workspace, training that broke. Others are worth knowing and are not worth an
 * email each: a contract went out, a plan changed, an agent finished training.
 *
 * Sending the second kind immediately is how a notification system teaches
 * people to filter it. The **in-app notification still appears at once** — what
 * is deferred is the interruption, not the information.
 *
 * `digestible: true` in `src/config/events.js` is what puts an event here.
 *
 * ## What the digest deliberately does not do
 *
 * It does not include anything the recipient has already read. Somebody who saw
 * it in the bell menu does not need an email about it, and a digest full of
 * things you already dealt with is one you stop opening.
 */

/**
 * Send one digest per person with unread, undigested notifications.
 *
 * @param {object} [options]
 * @param {number} [options.minItems]  below this, it waits for the next run
 * @param {Date} [options.now]
 * @param {boolean} [options.dryRun]
 */
/** See the `createdAt` filter below. */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export async function runNotificationDigest({ minItems = 1, now = new Date(), dryRun = false } = {}) {
  const pending = await runAsSystem('find notifications awaiting a digest', () =>
    prisma.notification.findMany({
      where: {
        digestedAt: null,
        // Already read means already seen. Emailing it would be telling
        // somebody about something they dealt with an hour ago.
        readAt: null,
        /*
         * `createdAt` is stamped by the database's clock, `now` by this
         * process's. They differ — by ~5 ms against the local container, by
         * more against a managed database — and a notification created just
         * before the run could land "after" it and wait a whole digest
         * cycle. That was the intermittent failure in notifications.test.js
         * for several phases. A minute of tolerance absorbs any sane skew;
         * including something created during the run is harmless, because
         * the idempotency key below is per last item.
         */
        createdAt: { lte: new Date(now.getTime() + CLOCK_SKEW_TOLERANCE_MS) },
      },
      orderBy: { createdAt: 'asc' },
      take: 5000,
    }),
  );

  /** @type {Map<string, {kind: 'admin'|'tenant', id: string, items: object[]}>} */
  const bySubject = new Map();

  for (const row of pending) {
    const key = row.adminStaffId ? `admin:${row.adminStaffId}` : `tenant:${row.tenantUserId}`;
    if (!row.adminStaffId && !row.tenantUserId) continue;

    if (!bySubject.has(key)) {
      bySubject.set(key, {
        kind: row.adminStaffId ? 'admin' : 'tenant',
        id: row.adminStaffId ?? row.tenantUserId,
        items: [],
      });
    }
    bySubject.get(key).items.push(row);
  }

  const eligible = [...bySubject.values()].filter((s) => s.items.length >= minItems);

  if (dryRun) {
    return {
      dryRun: true,
      wouldSend: eligible.length,
      notifications: eligible.reduce((sum, s) => sum + s.items.length, 0),
    };
  }

  let sent = 0;

  for (const subject of eligible) {
    const recipient = await resolveRecipient(subject);
    if (!recipient) continue;

    try {
      await sendTemplatedEmail({
        templateKey: 'notification.digest',
        to: recipient.email,
        tenantId: recipient.tenantId ?? null,
        /*
         * Keyed on the subject and the newest notification in the batch. Two
         * runs over the same set produce the same key and send once; a run
         * after a new notification arrives produces a different one and sends
         * again, which is what should happen.
         */
        idempotencyKey: `digest:${subject.kind}:${subject.id}:${subject.items.at(-1).id}`,
        data: {
          firstName: recipient.firstName,
          count: subject.items.length,
          items: subject.items.map((n) => ({
            title: n.title,
            body: n.body,
            level: n.level,
            link: n.link ? `${env.APP_PUBLIC_URL}${n.link}` : null,
          })),
          notificationsUrl: `${env.APP_PUBLIC_URL}${
            subject.kind === 'admin' ? '/admin/notifications' : '/app/notifications'
          }`,
        },
      });

      // Marked digested whether or not the provider accepted it. The email
      // pipeline owns its own retries; re-including these in tomorrow's digest
      // would mean somebody eventually gets the same item three times.
      await runAsSystem('mark notifications digested', () =>
        prisma.notification.updateMany({
          where: { id: { in: subject.items.map((n) => n.id) } },
          data: { digestedAt: now },
        }),
      );

      sent += 1;
    } catch (error) {
      log.error({ err: error, subject: subject.id }, 'Digest failed for one recipient');
    }
  }

  if (sent > 0) log.info({ sent, recipients: eligible.length }, 'Notification digests sent');
  return { sent, recipients: eligible.length, notifications: pending.length };
}

async function resolveRecipient(subject) {
  if (subject.kind === 'admin') {
    const staff = await runAsSystem('load a digest recipient', () =>
      prisma.adminStaff.findFirst({
        where: { id: subject.id, status: 'ACTIVE', deletedAt: null },
        select: { email: true, firstName: true },
      }),
    );
    return staff ? { ...staff, tenantId: null } : null;
  }

  const user = await runAsSystem('load a digest recipient', () =>
    prisma.tenantUser.findFirst({
      where: { id: subject.id, status: 'ACTIVE', deletedAt: null },
      select: { email: true, firstName: true, tenantId: true },
    }),
  );
  return user;
}
