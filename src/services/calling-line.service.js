import { CALL_LANGUAGES, CALL_LIMITS, LIVE_STATUSES, callLine, voiceFor } from '../config/calling.js';
import { env } from '../config/env.js';
import * as counters from '../lib/counter-store.js';
import { createLogger } from '../lib/logger.js';
import { withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { endMarkup, listenMarkup, placeCall, recordingSidFrom, transferMarkup } from '../lib/twilio-calls.js';
import { nextTurn } from './calling-brain.service.js';
import { keepTurn, openingFor, phoneAccount, readiness, review, withinHours } from './calling.service.js';
import { recordUsage } from './usage.service.js';

const log = createLogger('calling-line');

/**
 * The live half of the calling agent (2026-12-21): who to dial next, and what
 * happens on the line, turn by turn, as the phone provider reports it.
 *
 * Everything here runs without a signed-in person — from the scheduler or a
 * signed webhook — so every query names its workspace and runs as the system.
 */

const callUrl = (callId, step) => `${env.API_PUBLIC_URL}/v1/voice/agent/calls/${callId}/${step}`;
const speakerOf = (agent) => ({ voice: voiceFor(agent.language, agent.voice).id, language: agent.language });
const listen = (agent, callId, text) =>
  listenMarkup(text, {
    ...speakerOf(agent),
    speech: (CALL_LANGUAGES[agent.language] ?? CALL_LANGUAGES['en-IN']).speech,
    turnUrl: callUrl(callId, 'turn'),
  });

// =============================================================================
//  Dialling
// =============================================================================

/** A call the provider never told us the end of. Longer than any call can last. */
async function closeLostCalls() {
  const cutoff = new Date(Date.now() - 45 * 60_000);
  const { count } = await prisma.phoneCall.updateMany({
    where: { status: { in: LIVE_STATUSES }, direction: { not: 'TEST' }, updatedAt: { lt: cutoff } },
    data: { status: 'FAILED', endedAt: new Date(), error: 'The phone provider never reported the end of this call.' },
  });
  // A test nobody ended: the browser tab was closed.
  await prisma.phoneCall.updateMany({
    where: { status: 'IN_PROGRESS', direction: 'TEST', updatedAt: { lt: cutoff } },
    data: { status: 'COMPLETED', endedAt: new Date() },
  });
  if (count > 0) log.warn({ count }, 'Closed calls the provider went silent on');
}

/**
 * Dial whoever is due, for one workspace or all of them.
 *
 * One dialler per agent at a time: the "how many lines are free" sum below is
 * only right if nobody else is spending those lines.
 */

/** A phone call's model usage belongs to its agent, under Calling (Phase 48.1). */
function callMetering(call, agent) {
  return {
    tenantId: call.tenantId,
    agentId: agent?.agentId,
    feature: 'CALLING',
    channel: 'phone',
    actorType: 'SYSTEM',
    resourceType: 'phone_call',
    resourceId: call.id,
  };
}

export async function dispatchCalls({ tenantId } = {}) {
  return runAsSystem('dial due calls', async () => {
    if (!tenantId) await closeLostCalls();
    const agents = await prisma.callingAgent.findMany({
      where: { status: 'ACTIVE', approval: 'APPROVED', phoneMode: { not: 'NONE' }, tenant: { status: 'ACTIVE' }, ...(tenantId ? { tenantId } : {}) },
    });
    let dialled = 0;
    for (const agent of agents) dialled += await dialAlone(agent);
    return { agents: agents.length, dialled };
  });
}

/**
 * Run the dialler for one agent, alone. Whoever finds it already running
 * leaves a note first, and the one running looks for the note after letting
 * go: a call added in the middle of a run is dialled now, not next minute.
 */
async function dialAlone(agent) {
  const lock = `calling:dialler:${agent.id}`;
  const note = `calling:dial-again:${agent.id}`;
  await counters.increment(note, 60_000);
  let dialled = 0;
  while ((await counters.peek(note)) > 0) {
    if ((await counters.increment(lock, 60_000)) > 1) break;
    try {
      await counters.reset(note);
      dialled += await dialFor(agent);
    } catch (error) {
      // One workspace's trouble must not stop everybody else's calls.
      log.error({ err: error, callingAgentId: agent.id }, 'The dialler failed for one workspace');
    } finally {
      await counters.reset(lock);
    }
  }
  return dialled;
}

async function dialFor(agent) {
  if (!withinHours(agent)) return 0;
  const now = new Date();
  const dayStart = new Date(now.getTime() - 24 * 3_600_000);
  const [live, today] = await Promise.all([
    prisma.phoneCall.count({ where: { callingAgentId: agent.id, status: { in: LIVE_STATUSES }, direction: { not: 'TEST' } } }),
    prisma.phoneCall.count({ where: { callingAgentId: agent.id, direction: 'OUTBOUND', startedAt: { gte: dayStart } } }),
  ]);
  const free = Math.min(agent.maxConcurrent - live, agent.dailyCallLimit - today);
  if (free <= 0) return 0;

  const due = await prisma.phoneCall.findMany({
    where: {
      callingAgentId: agent.id,
      direction: 'OUTBOUND',
      status: 'QUEUED',
      OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
      AND: [{ OR: [{ campaignId: null }, { campaign: { status: 'RUNNING', deletedAt: null } }] }],
    },
    orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
    take: free,
  });
  if (due.length === 0) return 0;

  const { canCall, steps } = await readiness(agent.tenantId, agent);
  if (!canCall) {
    log.info({ callingAgentId: agent.id, missing: steps.filter((step) => !step.ok).map((step) => step.key) }, 'Calls are waiting but may not be made');
    return 0;
  }

  let dialled = 0;
  for (const call of due) if (await dial(agent, call)) dialled += 1;
  return dialled;
}

async function dial(agent, call) {
  // Claimed with a condition, so no two diallers can ring the same person.
  const claimed = await prisma.phoneCall.updateMany({
    where: { id: call.id, status: 'QUEUED' },
    data: { status: 'DIALING', attempt: { increment: 1 }, startedAt: new Date(), endedAt: null, error: null, silentTurns: 0 },
  });
  if (claimed.count !== 1) return false;

  const never = await prisma.doNotCall.findFirst({ where: { tenantId: agent.tenantId, phone: call.phone } });
  if (never || !agent.allowedPrefixes.some((prefix) => call.phone.startsWith(prefix))) {
    await prisma.phoneCall.update({
      where: { id: call.id },
      data: { status: 'CANCELLED', endedAt: new Date(), endReason: never ? 'do_not_call' : 'country_not_allowed' },
    });
    return false;
  }

  const account = phoneAccount(agent);
  try {
    const providerCallId = await placeCall(account, {
      to: call.phone,
      from: account.from,
      answerUrl: callUrl(call.id, 'answer'),
      statusUrl: callUrl(call.id, 'status'),
      maxMinutes: agent.maxCallMinutes,
      record: agent.recordCalls,
      leaveVoicemail: Boolean(agent.voicemailMessage),
    });
    await prisma.phoneCall.update({ where: { id: call.id }, data: { providerCallId } });
    return true;
  } catch (error) {
    log.warn({ err: error, callId: call.id }, 'Could not place a call');
    await prisma.phoneCall.update({
      where: { id: call.id },
      data: { status: 'FAILED', endedAt: new Date(), error: String(error.message).slice(0, 300) },
    });
    await settleCampaign(call.campaignId);
    return false;
  }
}

/** Dial soon, without making the caller wait or fail with it. */
export function dialSoon(tenantId) {
  dispatchCalls({ tenantId }).catch((error) => log.error({ err: error, tenantId }, 'Dialling failed'));
}

// =============================================================================
//  Webhooks: which call, and is this really the provider
// =============================================================================

/** The call a webhook is about, with the account whose token signed it. */
export async function callForWebhook(callId) {
  return runAsSystem('find the call a webhook is about', async () => {
    const call = await prisma.phoneCall.findUnique({ where: { id: callId }, include: { callingAgent: true, campaign: true } });
    if (!call || call.direction === 'TEST') return null;
    return { call, agent: call.callingAgent, account: phoneAccount(call.callingAgent) };
  });
}

/** The agent behind a number somebody dialled, or the call a provider id names. */
export async function agentForNumber(to, accountSid) {
  // A repeated form field arrives as an array: not a phone number.
  if (typeof to !== 'string' || typeof accountSid !== 'string') return null;
  return runAsSystem('find the agent behind a dialled number', async () => {
    const candidates = await prisma.callingAgent.findMany({
      where: { OR: [{ phoneMode: 'OWN', fromNumber: to }, { phoneMode: 'PLATFORM', platformNumber: to }] },
    });
    for (const agent of candidates) {
      const account = phoneAccount(agent);
      // The number *and* the account must match: two workspaces could type the
      // same number, and only one of them owns it.
      if (account && account.accountSid === accountSid) return { agent, account };
    }
    return null;
  });
}

/** The provider's id must be the one we dialled; a late first webhook sets it. */
async function sameCall(call, callSid) {
  if (!callSid) return false;
  if (call.providerCallId) return call.providerCallId === callSid;
  await prisma.phoneCall.update({ where: { id: call.id }, data: { providerCallId: callSid } });
  return true;
}

// =============================================================================
//  On the line
// =============================================================================

/** Somebody — or something — picked up. */
export async function onAnswer({ call, agent }, body) {
  return runAsSystem('a call was answered', async () => {
    if (!LIVE_STATUSES.includes(call.status) || !(await sameCall(call, body.CallSid))) return endMarkup();

    const answeredBy = String(body.AnsweredBy ?? '');
    if (/^(machine|fax)/.test(answeredBy)) {
      const leave = agent.voicemailMessage && answeredBy.startsWith('machine_end');
      const message = leave ? `${callLine(agent, 'disclosure', { contactName: call.contactName })} ${agent.voicemailMessage}` : null;
      await prisma.phoneCall.update({
        where: { id: call.id },
        data: {
          status: 'VOICEMAIL',
          endReason: leave ? 'left_message' : 'machine',
          ...(message ? { transcript: [{ role: 'agent', text: message, at: new Date().toISOString() }] } : {}),
        },
      });
      return endMarkup(message, speakerOf(agent));
    }

    const opening = openingFor(agent, call.contactName);
    await prisma.phoneCall.update({
      where: { id: call.id },
      data: {
        status: 'IN_PROGRESS',
        answeredAt: new Date(),
        transcript: [{ role: 'agent', text: opening, at: new Date().toISOString() }],
      },
    });
    return listen(agent, call.id, opening);
  });
}

/** They said something, or nothing. */
export async function onTurn({ call, agent, account }, body) {
  return runAsSystem('a turn on a call', async () => {
    if (call.status !== 'IN_PROGRESS' || !(await sameCall(call, body.CallSid))) return endMarkup();
    const speaker = speakerOf(agent);
    const said = String(body.SpeechResult ?? '').trim().slice(0, 2000);

    // Once is a bad line; twice in a row is nobody there.
    const misheard = async () => {
      await prisma.phoneCall.update({ where: { id: call.id }, data: { silentTurns: { increment: 1 } } });
      return call.silentTurns >= 1
        ? endMarkup(callLine(agent, 'goodbye'), speaker)
        : listen(agent, call.id, callLine(agent, 'reprompt'));
    };
    if (!said) return misheard();

    if (call.transcript.length >= CALL_LIMITS.turns * 2) return endMarkup(callLine(agent, 'goodbye'), speaker);

    let turn;
    try {
      turn = await withMetering(callMetering(call, agent), () => nextTurn({ agent, campaign: call.campaign, call, said }));
    } catch (error) {
      log.warn({ err: error, callId: call.id }, 'The agent could not answer in time');
      return misheard();
    }

    const say =
      turn.say ||
      { end: callLine(agent, 'goodbye'), transfer: callLine(agent, 'transfer') }[turn.action] ||
      callLine(agent, 'reprompt');
    await keepTurn(call, { said, say, turn });

    if (turn.action === 'end') {
      await prisma.phoneCall.update({ where: { id: call.id }, data: { endReason: 'agent_finished' } });
      return endMarkup(say, speaker);
    }
    if (turn.action === 'transfer' && account) {
      await prisma.phoneCall.update({ where: { id: call.id }, data: { endReason: 'transferred' } });
      return transferMarkup(say, agent.transferNumber, account.from, speaker);
    }
    return listen(agent, call.id, say);
  });
}

const FINAL = { completed: 'COMPLETED', busy: 'BUSY', 'no-answer': 'NO_ANSWER', failed: 'FAILED', canceled: 'CANCELLED' };

/** The provider's progress reports. The last one closes, bills and reviews the call. */
export async function onStatus({ call, agent }, body) {
  return runAsSystem('a call changed state', async () => {
    if (!(await sameCall(call, body.CallSid))) return;
    const reported = String(body.CallStatus ?? '');

    if (reported === 'ringing') {
      await prisma.phoneCall.updateMany({ where: { id: call.id, status: 'DIALING' }, data: { status: 'RINGING' } });
      return;
    }
    if (!FINAL[reported]) return;

    const seconds = Math.max(0, Math.round(Number(body.CallDuration) || 0));
    const minutes = Math.ceil(seconds / 60);
    const machine = call.status === 'VOICEMAIL';
    // Picked up but never spoken to: they hung up while we checked who it was.
    const answered = call.status === 'IN_PROGRESS';
    let status = FINAL[reported];
    if (machine) status = 'VOICEMAIL';
    else if (reported === 'completed' && !answered) status = 'NO_ANSWER';

    // Conditional: providers repeat themselves, and a call is billed once.
    const closed = await prisma.phoneCall.updateMany({
      where: { id: call.id, endedAt: null, status: { in: [...LIVE_STATUSES, 'VOICEMAIL'] } },
      data: {
        status,
        endedAt: new Date(),
        durationSeconds: seconds,
        billedMinutes: { increment: minutes },
        recordingSid: recordingSidFrom(body.RecordingSid ?? body.RecordingUrl) ?? undefined,
        ...(status === 'FAILED' ? { error: 'The number could not be reached.' } : {}),
      },
    });
    if (closed.count !== 1) return;

    await recordUsage({
      tenantId: call.tenantId,
      agentId: agent.agentId,
      metric: 'CALL_MINUTES',
      quantity: minutes,
      unit: 'minutes',
      feature: 'CALLING',
      channel: 'phone',
      actorType: 'SYSTEM',
      resourceType: 'phone_call',
      resourceId: call.id,
      idempotencyKey: `call:${call.id}:${call.attempt ?? 1}`,
      meta: { phoneCallId: call.id, direction: call.direction, status },
    });

    const again =
      call.direction === 'OUTBOUND' &&
      call.endReason !== 'hung_up_by_team' &&
      call.attempt < agent.maxAttempts &&
      (['NO_ANSWER', 'BUSY'].includes(status) || (machine && call.endReason !== 'left_message'));
    if (again) {
      await prisma.phoneCall.update({
        where: { id: call.id },
        data: {
          status: 'QUEUED',
          providerCallId: null,
          endedAt: null,
          endReason: `retry_after_${status.toLowerCase()}`,
          scheduledAt: new Date(Date.now() + agent.retryMinutes * 60_000),
        },
      });
    } else if (answered) {
      await review(call.id);
    }
    await settleCampaign(call.campaignId);
  });
}

/** A campaign is finished when nobody on it is waiting or on the line. */
async function settleCampaign(campaignId) {
  if (!campaignId) return;
  const open = await prisma.phoneCall.count({ where: { campaignId, status: { in: ['QUEUED', ...LIVE_STATUSES] } } });
  if (open === 0) {
    await prisma.callCampaign.updateMany({ where: { id: campaignId, status: 'RUNNING' }, data: { status: 'COMPLETED' } });
  }
}

/** Somebody phoned the agent's number. */
export async function onIncoming({ agent }, body) {
  return runAsSystem('an incoming call', async () => {
    const { steps } = await readiness(agent.tenantId, agent);
    // Hours do not apply: they chose to call. Everything else does.
    if (!steps.every((step) => step.ok)) return endMarkup(callLine(agent, 'goodbye'), speakerOf(agent));

    const from = /^\+[1-9]\d{7,14}$/.test(body.From ?? '') ? body.From : null;
    const known = from
      ? await prisma.phoneCall.findFirst({
          where: { tenantId: agent.tenantId, phone: from, contactName: { not: null } },
          orderBy: { createdAt: 'desc' },
          select: { contactName: true, context: true },
        })
      : null;
    const now = new Date();
    const opening = openingFor(agent, known?.contactName);
    const call = await prisma.phoneCall.create({
      data: {
        tenantId: agent.tenantId,
        callingAgentId: agent.id,
        direction: 'INBOUND',
        phone: from,
        contactName: known?.contactName ?? null,
        context: known?.context ?? {},
        status: 'IN_PROGRESS',
        attempt: 1,
        startedAt: now,
        answeredAt: now,
        providerCallId: body.CallSid,
        transcript: [{ role: 'agent', text: opening, at: now.toISOString() }],
      },
    });
    return listen(agent, call.id, opening);
  });
}

/** The call a provider's id names — for the status report of an incoming call. */
export async function callIdFor(providerCallId) {
  if (!/^CA[0-9a-f]{32}$/i.test(providerCallId ?? '')) return null;
  const call = await runAsSystem('find a call by its provider id', () =>
    prisma.phoneCall.findUnique({ where: { providerCallId }, select: { id: true } }),
  );
  return call?.id ?? null;
}
