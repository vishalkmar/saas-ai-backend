import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('lead-notification');

/**
 * "A new lead came in" (module 3.06).
 *
 * Phase 10 replaces the inline HTML here with the template manager and adds
 * `EmailLog` persistence and a retry queue. What stays is the recipient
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

  const link = `${env.APP_PUBLIC_URL}/admin/leads/${lead.id}`;

  await sendMail({
    to: recipients,
    subject: `New lead: ${lead.companyName}`,
    tag: 'lead-new',
    text: [
      `New lead from the marketing site.`,
      ``,
      `Company:  ${lead.companyName}`,
      `Contact:  ${lead.contactName} <${lead.email}>`,
      lead.phone ? `Phone:    ${lead.phone}` : null,
      lead.interestedPlan ? `Interest: ${lead.interestedPlan.name}` : null,
      lead.utmSource ? `Source:   ${lead.utmSource} / ${lead.utmCampaign ?? '—'}` : null,
      ``,
      lead.message ? `Message:\n${lead.message}` : null,
      ``,
      `Open it: ${link}`,
    ]
      .filter((line) => line !== null)
      .join('\n'),
    html: newLeadHtml(lead, link),
  });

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

function newLeadHtml(lead, link) {
  const row = (label, value) =>
    value
      ? `<tr>
           <td style="padding:6px 12px 6px 0;color:#6b7280;font-size:13px;white-space:nowrap">${label}</td>
           <td style="padding:6px 0;font-size:14px;color:#1f2430">${escapeHtml(value)}</td>
         </tr>`
      : '';

  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1f2430">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="100%" style="max-width:560px;background:#fff;border-radius:12px;padding:28px">
      <tr><td>
        <p style="margin:0 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280">New lead</p>
        <h1 style="margin:0 0 20px;font-size:20px">${escapeHtml(lead.companyName)}</h1>

        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:20px">
          ${row('Contact', lead.contactName)}
          ${row('Email', lead.email)}
          ${row('Phone', lead.phone)}
          ${row('Company size', lead.companySize)}
          ${row('Website', lead.website)}
          ${row('Plan interest', lead.interestedPlan?.name)}
          ${row('Campaign', lead.utmSource ? `${lead.utmSource} / ${lead.utmCampaign ?? '—'}` : null)}
        </table>

        ${
          lead.message
            ? `<div style="background:#f6f7f9;border-radius:8px;padding:14px;margin-bottom:20px">
                 <p style="margin:0;font-size:14px;line-height:1.6;white-space:pre-wrap">${escapeHtml(lead.message)}</p>
               </div>`
            : ''
        }

        <a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-size:14px;font-weight:600">Open in the Admin Portal</a>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
