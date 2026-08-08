import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

const log = createLogger('lead-notification');

/**
 * "A new lead came in" (module 3.06; rewired in Phase 10).
 *
 * The markup moved to the template manager. What stays is the recipient
 * logic — who should hear about a lead is a business rule, not a template
 * concern.
 */

/**
 * Notifies the assigned owner if there is one, otherwise the whole Sales team.
 * An unassigned lead landing in one person's inbox is how leads get dropped;
 * an assigned one spamming the team is how people learn to ignore the alert.
 *
 * @param {import('@prisma/client').Lead & {owner?: {email: string}|null, interestedPlan?: {name: string}|null}} lead
 */
export async function notifySalesOfNewLead(lead) {
  const recipients = await resolveRecipients(lead);

  if (recipients.length === 0) {
    log.warn({ leadId: lead.id }, 'No active Sales staff to notify about a new lead');
    return { sent: false, reason: 'no_recipients' };
  }

  const data = {
    companyName: lead.companyName,
    contactName: lead.contactName,
    contactEmail: lead.email,
    phone: lead.phone,
    planInterest: lead.interestedPlan?.name ?? null,
    notes: lead.message ?? '(no message)',
    leadUrl: `${env.APP_PUBLIC_URL}/admin/leads/${lead.id}`,
  };

  // One send per recipient — see tenant-notification.service.js for why a
  // shared `to` list is the wrong shape for an internal notice.
  for (const to of recipients) {
    await sendTemplatedEmail({
      templateKey: 'lead.new_internal',
      to,
      idempotencyKey: `lead-new:${lead.id}:${to}`,
      data,
    });
  }

  return { sent: true, recipients: recipients.length };
}

async function resolveRecipients(lead) {
  if (lead.owner?.email) return [lead.owner.email];

  const salesTeam = await runAsSystem('find sales staff to notify', () =>
    prisma.adminStaff.findMany({
      where: { role: { in: ['SALES', 'SUPER_ADMIN'] }, status: 'ACTIVE', deletedAt: null },
      select: { email: true },
    }),
  );

  return salesTeam.map((staff) => staff.email);
}
