import { costRates } from '../config/cost-model.js';
import { env } from '../config/env.js';
import { LIVE_STATUSES } from '../config/calling.js';
import { ConflictError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { hangUp } from '../lib/twilio-calls.js';
import { recordAudit } from './audit.service.js';
import { minutesState, normalisePhone, phoneAccount } from './calling.service.js';

const log = createLogger('calling-admin');

/**
 * Our side of the calling agent (2026-12-21): who may make real calls, how
 * many, from which number — and what it costs us against what they pay.
 *
 * Staff see figures, never conversations: a transcript is a private talk
 * between a customer and their customer, and nothing on this screen needs it.
 */

const startOfMonth = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
};

export async function callingOverview() {
  return runAsSystem('calling, across every workspace', async () => {
    const since = startOfMonth();
    const [agents, month, live] = await Promise.all([
      prisma.callingAgent.findMany({
        include: { tenant: { select: { id: true, name: true, slug: true, status: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.phoneCall.groupBy({
        by: ['callingAgentId', 'status'],
        where: { direction: { not: 'TEST' }, startedAt: { gte: since } },
        _count: { _all: true },
        _sum: { billedMinutes: true, aiCost: true, tokensIn: true, tokensOut: true },
      }),
      prisma.phoneCall.groupBy({
        by: ['callingAgentId'],
        where: { direction: { not: 'TEST' }, status: { in: LIVE_STATUSES } },
        _count: { _all: true },
      }),
    ]);
    const tests = await prisma.phoneCall.groupBy({
      by: ['callingAgentId'],
      where: { direction: 'TEST', startedAt: { gte: since } },
      _count: { _all: true },
      _sum: { aiCost: true, tokensIn: true, tokensOut: true },
    });

    const linePerMinute = costRates().CALL_MINUTES;
    const workspaces = await Promise.all(
      agents.map(async (agent) => {
        const mine = month.filter((row) => row.callingAgentId === agent.id);
        const tested = tests.find((row) => row.callingAgentId === agent.id);
        const sum = (key) => mine.reduce((total, row) => total + (row._sum[key] ?? 0), 0) + (tested?._sum[key] ?? 0);
        const calls = mine.reduce((total, row) => total + row._count._all, 0);
        const answered = mine.filter((row) => ['COMPLETED', 'IN_PROGRESS'].includes(row.status)).reduce((t, r) => t + r._count._all, 0);
        const minutes = mine.reduce((total, row) => total + (row._sum.billedMinutes ?? 0), 0);
        const plan = await minutesState(agent.tenantId, agent);
        const extra = Math.max(0, plan.used - plan.included);
        // On their own phone account the line is their bill, not ours.
        const lineCostMinor = agent.phoneMode === 'PLATFORM' ? minutes * linePerMinute : 0;
        return {
          tenant: agent.tenant,
          agent: {
            name: agent.name,
            status: agent.status,
            purpose: agent.purpose,
            language: agent.language,
            phoneMode: agent.phoneMode,
            number: phoneNumberOf(agent),
          },
          controls: {
            approval: agent.approval,
            approvalNote: agent.approvalNote,
            requestedAt: agent.requestedAt,
            platformNumber: agent.platformNumber,
            maxConcurrent: agent.maxConcurrent,
            dailyCallLimit: agent.dailyCallLimit,
            monthlyMinuteCap: agent.monthlyMinuteCap,
            allowedPrefixes: agent.allowedPrefixes,
          },
          usage: {
            calls,
            answered,
            minutes,
            live: live.find((row) => row.callingAgentId === agent.id)?._count._all ?? 0,
            tests: tested?._count._all ?? 0,
            tokens: sum('tokensIn') + sum('tokensOut'),
          },
          money: {
            currency: plan.currency,
            minutesUsed: plan.used,
            includedMinutes: plan.included,
            pricePerExtraMinor: plan.pricePerExtraMinor,
            extraMinutes: extra,
            extraRevenueMinor: extra * plan.pricePerExtraMinor,
            aiCostMinor: Math.round(sum('aiCost')),
            lineCostMinor: Math.round(lineCostMinor),
          },
        };
      }),
    );

    const total = (pick) => workspaces.reduce((sum, row) => sum + pick(row), 0);
    return {
      platform: {
        accountConnected: Boolean(env.TELEPHONY_ACCOUNT_SID && env.TELEPHONY_AUTH_TOKEN),
        publicAddress: /^https:\/\//.test(env.API_PUBLIC_URL),
        schedulerOn: env.SCHEDULER_ENABLED,
        lineCostPerMinuteMinor: linePerMinute,
      },
      totals: {
        workspaces: workspaces.length,
        waitingApproval: workspaces.filter((row) => row.controls.approval === 'PENDING').length,
        calls: total((row) => row.usage.calls),
        minutes: total((row) => row.usage.minutes),
        live: total((row) => row.usage.live),
        costMinor: total((row) => row.money.aiCostMinor + row.money.lineCostMinor),
        extraRevenueMinor: total((row) => row.money.extraRevenueMinor),
      },
      workspaces,
    };
  });
}

const phoneNumberOf = (agent) => ({ OWN: agent.fromNumber, PLATFORM: agent.platformNumber })[agent.phoneMode] ?? null;

/** Approve, suspend, or change a workspace's limits. Suspending also stops what is running. */
export async function updateCallingControls(tenantId, patch) {
  return runAsSystem('change a workspace’s calling controls', async () => {
    const agent = await prisma.callingAgent.findUnique({ where: { tenantId } });
    if (!agent) throw new NotFoundError('Calling agent');

    const data = { ...patch };
    if (patch.platformNumber !== undefined) {
      data.platformNumber = patch.platformNumber ? normalisePhone(patch.platformNumber) : null;
      if (data.platformNumber) {
        const holder = await prisma.callingAgent.findUnique({ where: { platformNumber: data.platformNumber } });
        if (holder && holder.id !== agent.id) throw new ConflictError('That number already belongs to another workspace.');
      } else if (agent.phoneMode === 'PLATFORM') {
        data.phoneMode = 'NONE';
      }
    }
    // Before the change: suspending may also take away the account to hang up with.
    if (patch.approval === 'SUSPENDED') await stopEverything(agent);

    const updated = await prisma.callingAgent.update({ where: { id: agent.id }, data });
    const fields = ['approval', 'approvalNote', 'platformNumber', 'maxConcurrent', 'dailyCallLimit', 'monthlyMinuteCap', 'allowedPrefixes'];
    const pick = (row) => Object.fromEntries(fields.filter((key) => key in patch).map((key) => [key, row[key]]));
    await recordAudit({
      action: 'calling.controls_changed',
      entityType: 'CallingAgent',
      entityId: agent.id,
      tenantId,
      before: pick(agent),
      after: pick(updated),
    });
    return { tenantId, controls: pick({ ...updated, ...Object.fromEntries(fields.map((key) => [key, updated[key]])) }) };
  });
}

async function stopEverything(agent) {
  await prisma.callCampaign.updateMany({ where: { callingAgentId: agent.id, status: 'RUNNING' }, data: { status: 'PAUSED' } });
  const live = await prisma.phoneCall.findMany({
    where: { callingAgentId: agent.id, status: { in: LIVE_STATUSES }, direction: { not: 'TEST' }, providerCallId: { not: null } },
    select: { id: true, providerCallId: true },
  });
  const account = phoneAccount(agent);
  for (const call of live) {
    await prisma.phoneCall.update({ where: { id: call.id }, data: { endReason: 'hung_up_by_team' } });
    if (account) await hangUp(account, call.providerCallId).catch((error) => log.warn({ err: error, callId: call.id }, 'Could not hang up'));
  }
}
