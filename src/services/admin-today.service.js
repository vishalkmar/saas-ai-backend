import { prisma } from '../lib/prisma.js';
import { listJobs } from '../lib/scheduler.js';
import { runAsSystem } from '../lib/tenant-scope.js';

/**
 * The admin console's home: what needs a person today (Phase 36, 36.02).
 *
 * Counts only, chosen by role, so each member of staff lands on the work that
 * is theirs: Sales sees leads to contact, Support the tickets past their SLA,
 * Finance the money that is late, a Super Admin all of it plus the jobs that
 * failed. The wording and links belong to the screen; this decides what is
 * counted and who sees it — the same rules the screens behind each link
 * apply, so nobody is shown a count they cannot then open.
 */

const OPEN_LEAD = { notIn: ['SIGNED', 'ACTIVATED', 'LOST'] };
const OPEN_TICKET = { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER'] };

const SECTIONS = {
  sales: ['SUPER_ADMIN', 'SALES'],
  customers: ['SUPER_ADMIN', 'SALES', 'SUPPORT_AGENT'],
  support: ['SUPER_ADMIN', 'SUPPORT_AGENT', 'SALES', 'FINANCE_ADMIN'],
  finance: ['SUPER_ADMIN', 'FINANCE_ADMIN'],
  system: ['SUPER_ADMIN'],
};

/**
 * @param {object} params
 * @param {string} params.role
 * @param {string} params.staffId
 * @param {Date} [params.now]
 */
export async function adminToday({ role, staffId, now = new Date() }) {
  const may = (section) => SECTIONS[section].includes(role);
  const sections = [];

  await runAsSystem('count what needs a person today', async () => {
    if (may('sales')) {
      const [fresh, followUp, unowned] = await Promise.all([
        prisma.lead.count({ where: { stage: 'NEW', deletedAt: null } }),
        prisma.lead.count({ where: { stage: OPEN_LEAD, nextFollowUpAt: { lte: now }, deletedAt: null } }),
        prisma.lead.count({ where: { stage: OPEN_LEAD, ownerId: null, deletedAt: null } }),
      ]);
      sections.push({
        key: 'sales',
        items: [
          { key: 'leads.new', count: fresh },
          { key: 'leads.followUpDue', count: followUp, urgent: followUp > 0 },
          { key: 'leads.unowned', count: unowned },
        ],
      });
    }

    if (may('customers')) {
      const pending = await prisma.tenant.count({ where: { status: 'PENDING', deletedAt: null } });
      sections.push({ key: 'customers', items: [{ key: 'tenants.pending', count: pending }] });
    }

    if (may('support')) {
      const [breached, unassigned, mine] = await Promise.all([
        prisma.supportTicket.count({ where: { status: OPEN_TICKET, slaDueAt: { lt: now } } }),
        prisma.supportTicket.count({ where: { status: OPEN_TICKET, assignedToId: null } }),
        prisma.supportTicket.count({ where: { status: OPEN_TICKET, assignedToId: staffId } }),
      ]);
      sections.push({
        key: 'support',
        items: [
          { key: 'tickets.breached', count: breached, urgent: breached > 0 },
          { key: 'tickets.unassigned', count: unassigned },
          { key: 'tickets.mine', count: mine },
        ],
      });
    }

    if (may('finance')) {
      const lateWhere = {
        OR: [{ status: 'OVERDUE' }, { status: { in: ['OPEN', 'PARTIALLY_PAID'] }, dueAt: { lt: now } }],
      };
      const [late, lateSums, pastDue] = await Promise.all([
        prisma.invoice.count({ where: lateWhere }),
        prisma.invoice.aggregate({ where: lateWhere, _sum: { totalMinor: true, amountPaidMinor: true } }),
        prisma.subscription.count({ where: { status: { in: ['PAST_DUE', 'GRACE'] } } }),
      ]);
      sections.push({
        key: 'finance',
        items: [
          {
            key: 'invoices.overdue',
            count: late,
            amountMinor: (lateSums._sum.totalMinor ?? 0) - (lateSums._sum.amountPaidMinor ?? 0),
            urgent: late > 0,
          },
          { key: 'subscriptions.pastDue', count: pastDue, urgent: pastDue > 0 },
        ],
      });
    }
  });

  if (may('system')) {
    const failing = listJobs().filter((job) => job.lastRun?.status === 'failed');
    sections.push({
      key: 'system',
      items: [
        {
          key: 'jobs.failing',
          count: failing.length,
          urgent: failing.length > 0,
          names: failing.map((j) => j.name),
        },
      ],
    });
  }

  const urgent = sections
    .flatMap((section) => section.items)
    .filter((item) => item.urgent && item.count > 0).length;
  return { generatedAt: now, role, urgent, sections };
}
