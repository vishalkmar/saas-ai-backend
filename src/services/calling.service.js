import { randomUUID } from 'node:crypto';

import {
  CALLING_HOURS,
  CALL_LANGUAGES,
  CALL_LIMITS,
  CALL_OUTCOMES,
  CALL_PURPOSES,
  CALL_TONES,
  LIVE_STATUSES,
  callLine,
  voiceFor,
} from '../config/calling.js';
import { env, isTest } from '../config/env.js';
import { ConflictError, InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { decryptSecret, encryptSecret } from '../lib/field-crypto.js';
import { llmCapability } from '../lib/llm.js';
import { createLogger } from '../lib/logger.js';
import { withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { checkAccount, fetchRecording, hangUp } from '../lib/twilio-calls.js';
import { recordAudit } from './audit.service.js';
import { nextTurn, reviewCall } from './calling-brain.service.js';
import { resolvePlanForTenant } from './plan.service.js';
import { usageThisPeriod } from './usage.service.js';
import { getLimit } from './entitlement.service.js';
import { withLimitSlot } from './quota.service.js';

const log = createLogger('calling');

/**
 * The calling agent (2026-12-21): an AI that phones people for a workspace.
 *
 * One per workspace. It has its own knowledge (a CALLING-purpose agent, trained
 * in the same Training Studio), its own voice and script, campaigns of people
 * to call, and a record of every call with what came of it.
 *
 * ## Who can make a real phone ring
 *
 * Setting up and testing in the browser is open to every workspace. A real
 * call needs all of: the customer switched the agent on; **our staff approved
 * calling** for them; a phone number; minutes left on their plan; and calling
 * hours. `readiness()` is the single place that says which are missing — the
 * screen shows it and the dialler obeys it.
 *
 * ## Money
 *
 * Minutes are metered as `CALL_MINUTES`, which the plan's included minutes and
 * per-minute overage price already bill (overage.service.js). Nothing here
 * charges anybody a second time.
 */

// =============================================================================
//  The agent
// =============================================================================

export async function findCallingAgent(tenantId) {
  return prisma.callingAgent.findFirst({ where: { tenantId } });
}

export async function requireCallingAgent(tenantId) {
  const agent = await findCallingAgent(tenantId);
  if (!agent) throw new NotFoundError('Calling agent');
  return agent;
}

/** Everything a screen may see. The phone account's token is never among it. */
export function presentAgent(agent) {
  const { authToken, ...rest } = agent;
  return {
    ...rest,
    accountSid: agent.accountSid ? `${agent.accountSid.slice(0, 6)}…${agent.accountSid.slice(-4)}` : null,
    hasAuthToken: Boolean(authToken),
    voiceLabel: voiceFor(agent.language, agent.voice).label,
    languageLabel: CALL_LANGUAGES[agent.language]?.label ?? agent.language,
    accent: CALL_LANGUAGES[agent.language]?.accent ?? null,
    // What a person hears first, exactly.
    firstWords: openingFor(agent),
  };
}

/** The choices the setup screen offers. */
export function callingOptions() {
  return {
    languages: Object.entries(CALL_LANGUAGES).map(([id, spec]) => ({
      id,
      label: spec.label,
      accent: spec.accent,
      voices: spec.voices,
    })),
    tones: Object.entries(CALL_TONES).map(([id, description]) => ({ id, description })),
    purposes: Object.entries(CALL_PURPOSES).map(([id, spec]) => ({ id, ...spec })),
    outcomes: Object.entries(CALL_OUTCOMES).map(([id, spec]) => ({ id, ...spec })),
    hours: CALLING_HOURS,
    limits: CALL_LIMITS,
  };
}

/** What to paste into the phone provider so that people can call the agent back. */
export const incomingAddresses = () => ({
  voiceUrl: `${env.API_PUBLIC_URL}/v1/voice/agent/incoming`,
  statusUrl: `${env.API_PUBLIC_URL}/v1/voice/agent/incoming/status`,
});

export async function createCallingAgent(tenantId, input, userId) {
  if (await findCallingAgent(tenantId)) {
    throw new ConflictError('This workspace already has its calling agent. Edit it instead.');
  }
  const id = randomUUID();
  const agentId = randomUUID();
  const voice = voiceFor(input.language, input.voice).id;
  await withLimitSlot(tenantId, 'calling_agents', () => runAsSystem('create a calling agent', () =>
    prisma.$transaction([
      prisma.agent.create({
        data: {
          id: agentId,
          tenantId,
          name: `${input.name} (calls)`.slice(0, 80),
          slug: `calling-${id.slice(0, 8)}`,
          description: 'What the calling agent knows.',
          purpose: 'CALLING',
          status: 'DRAFT',
        },
      }),
      prisma.callingAgent.create({ data: { ...input, voice, id, tenantId, agentId } }),
    ]),
  ));
  await recordAudit({
    action: 'calling.agent_created',
    entityType: 'CallingAgent',
    entityId: id,
    tenantId,
    after: { name: input.name, language: input.language },
    actor: userId ? { id: userId } : undefined,
  });
  return presentAgent(await requireCallingAgent(tenantId));
}

export async function updateCallingAgent(tenantId, patch) {
  const agent = await requireCallingAgent(tenantId);
  const language = patch.language ?? agent.language;
  const windowStart = patch.windowStart ?? agent.windowStart;
  const windowEnd = patch.windowEnd ?? agent.windowEnd;
  if (windowStart >= windowEnd) {
    throw new ValidationError([{ path: 'windowEnd', message: 'Calling hours must end after they start.' }]);
  }
  const updated = await prisma.callingAgent.update({
    where: { id: agent.id },
    data: {
      ...patch,
      // A voice belongs to its language: changing one without the other would
      // have a Hindi voice reading Tamil.
      voice: voiceFor(language, patch.voice ?? agent.voice).id,
      ...(patch.transferNumber !== undefined
        ? { transferNumber: patch.transferNumber ? normalisePhone(patch.transferNumber) : null }
        : {}),
    },
  });
  if (patch.name) {
    await prisma.agent.update({ where: { id: agent.agentId }, data: { name: `${patch.name} (calls)`.slice(0, 80) } });
  }
  return presentAgent(updated);
}

/** The first thing said: who is calling (always), recording notice, then their opening. */
export function openingFor(agent, contactName) {
  return [
    callLine(agent, 'disclosure', { contactName }),
    agent.recordCalls ? callLine(agent, 'recording') : '',
    agent.opening,
  ]
    .filter(Boolean)
    .join(' ');
}

// =============================================================================
//  The phone line
// =============================================================================

/**
 * `98765 43210`, `098765-43210`, `+91 98765 43210` → `+919876543210`.
 * A bare ten-digit Indian mobile is taken as one; anything else needs its
 * country code, because guessing a country dials a stranger.
 */
export function normalisePhone(value) {
  let digits = String(value ?? '')
    .trim()
    .replace(/[\s().-]/g, '')
    .replace(/^00/, '+');
  if (/^0?[6-9]\d{9}$/.test(digits)) digits = `+91${digits.slice(-10)}`;
  else if (/^91[6-9]\d{9}$/.test(digits)) digits = `+${digits}`;
  if (!/^\+[1-9]\d{7,14}$/.test(digits)) {
    throw new ValidationError(
      [{ path: 'phone', message: `"${String(value).slice(0, 30)}" is not a phone number. Use the country code, like +91 98765 43210.` }],
      'That is not a phone number we can call.',
    );
  }
  return digits;
}

const platformReady = () => Boolean(env.TELEPHONY_ACCOUNT_SID && env.TELEPHONY_AUTH_TOKEN);

/** The account and caller number this agent dials with, or null. */
export function phoneAccount(agent) {
  if (agent.phoneMode === 'OWN' && agent.accountSid && agent.authToken && agent.fromNumber) {
    return { accountSid: agent.accountSid, authToken: decryptSecret(agent.authToken), from: agent.fromNumber };
  }
  if (agent.phoneMode === 'PLATFORM' && agent.platformNumber && platformReady()) {
    return { accountSid: env.TELEPHONY_ACCOUNT_SID, authToken: env.TELEPHONY_AUTH_TOKEN, from: agent.platformNumber };
  }
  return null;
}

/** Connect the customer's own Twilio account. Checked before it is kept. */
export async function connectPhone(tenantId, { accountSid, authToken, fromNumber }) {
  const agent = await requireCallingAgent(tenantId);
  const token = authToken || (agent.authToken && agent.accountSid === accountSid ? decryptSecret(agent.authToken) : null);
  if (!token) throw new ValidationError([{ path: 'authToken', message: 'Enter the Auth Token.' }]);
  const from = normalisePhone(fromNumber);
  const checked = await checkAccount({ accountSid, authToken: token }, from);
  const updated = await prisma.callingAgent.update({
    where: { id: agent.id },
    data: { phoneMode: 'OWN', accountSid, authToken: encryptSecret(token), fromNumber: from, phoneCheckedAt: new Date() },
  });
  await recordAudit({
    action: 'calling.phone_connected',
    entityType: 'CallingAgent',
    entityId: agent.id,
    tenantId,
    after: { fromNumber: from, trial: checked.trial },
  });
  return { agent: presentAgent(updated), ...checked };
}

export async function usePlatformNumber(tenantId) {
  const agent = await requireCallingAgent(tenantId);
  if (!agent.platformNumber) {
    throw new InvalidStateError('No number has been given to this workspace yet. Ask our team for one.');
  }
  return presentAgent(await prisma.callingAgent.update({ where: { id: agent.id }, data: { phoneMode: 'PLATFORM' } }));
}

export async function disconnectPhone(tenantId) {
  const agent = await requireCallingAgent(tenantId);
  const updated = await prisma.callingAgent.update({
    where: { id: agent.id },
    data: { phoneMode: 'NONE', accountSid: null, authToken: null, fromNumber: null, phoneCheckedAt: null },
  });
  await recordAudit({ action: 'calling.phone_disconnected', entityType: 'CallingAgent', entityId: agent.id, tenantId });
  return presentAgent(updated);
}

/** The customer asks our team to let them make real calls. */
export async function requestApproval(tenantId) {
  const agent = await requireCallingAgent(tenantId);
  if (agent.approval === 'APPROVED') return presentAgent(agent);
  if (agent.approval === 'SUSPENDED') throw new InvalidStateError('Calling is suspended for this workspace. Contact support.');
  return presentAgent(
    await prisma.callingAgent.update({ where: { id: agent.id }, data: { approval: 'PENDING', requestedAt: new Date() } }),
  );
}

// =============================================================================
//  May it call, right now?
// =============================================================================

/** Minutes used and what the plan says about them. */
export async function minutesState(tenantId, agent) {
  const [usage, plan, limit] = await Promise.all([
    usageThisPeriod(tenantId),
    resolvePlanForTenant(tenantId),
    getLimit(tenantId, 'call_minutes_per_period'),
  ]);
  const used = usage.CALL_MINUTES ?? 0;
  // Phase 48.4: the effective limit. Unlimited minutes are shown as included forever.
  const included = limit.unlimited ? Number.MAX_SAFE_INTEGER : limit.value;
  const pricePerExtraMinor = limit.mode === 'OVERAGE' ? limit.overagePriceMinor : 0;
  const cap = agent?.monthlyMinuteCap ?? null;
  // Beyond the plan only if the plan says what a minute costs: nobody is
  // billed a price they never agreed to.
  const withinPlan = used < included || pricePerExtraMinor > 0;
  const withinCap = cap === null || used < cap;
  return { used, included, pricePerExtraMinor, cap, currency: plan?.currency ?? 'INR', available: withinPlan && withinCap };
}

/** The hour and weekday where the people being called live. */
function localTime(agent, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: agent.timezone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return { hour: Number(parts.hour), day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday) };
}

export function withinHours(agent, now = new Date()) {
  const { hour, day } = localTime(agent, now);
  const start = Math.max(agent.windowStart, CALLING_HOURS.earliest);
  const end = Math.min(agent.windowEnd, CALLING_HOURS.latest);
  return agent.days.includes(day) && hour >= start && hour < end;
}

let publicAddressForTests = false;
/** Test seam only: the suite has no public address and fakes the provider. */
export function __setPublicAddressForTests(value) {
  if (!isTest) throw new Error('__setPublicAddressForTests is a test seam.');
  publicAddressForTests = Boolean(value);
}

function publicAddress() {
  if (publicAddressForTests) return true;
  return /^https:\/\//.test(env.API_PUBLIC_URL) && !/localhost|127\.0\.0\.1/.test(env.API_PUBLIC_URL);
}

/**
 * The go-live checklist, and the dialler's gate. Every `ok` must be true for a
 * real call; `withinHours` is reported apart because it fixes itself.
 */
export async function readiness(tenantId, agent) {
  const minutes = await minutesState(tenantId, agent);
  const approval = {
    NONE: 'Ask our team to switch on real calls for you.',
    PENDING: 'Your request is with our team.',
    SUSPENDED: agent.approvalNote || 'Our team has suspended calling. Contact support.',
    APPROVED: 'Approved.',
  }[agent.approval];
  const steps = [
    { key: 'phone', label: 'Phone number connected', ok: Boolean(phoneAccount(agent)), help: 'Connect your Twilio number, or use one from us.' },
    { key: 'approval', label: 'Real calls approved', ok: agent.approval === 'APPROVED', help: approval },
    { key: 'minutes', label: 'Call minutes available', ok: minutes.available, help: `${minutes.used} of ${minutes.included} included minutes used this month.` },
    { key: 'server', label: 'Server reachable by the phone network', ok: publicAddress(), help: 'The platform needs a public https address (API_PUBLIC_URL). Our team sets this.' },
    { key: 'ai', label: 'AI model available', ok: llmCapability().available, help: 'No AI model is configured on the platform.' },
    { key: 'active', label: 'Agent switched on', ok: agent.status === 'ACTIVE', help: 'Switch it on when you are happy with your test calls.' },
  ];
  return { steps, minutes, withinHours: withinHours(agent), canCall: steps.every((step) => step.ok) };
}

// =============================================================================
//  Campaigns and people
// =============================================================================

function assertConsent(value) {
  if (value !== true) {
    throw new ValidationError([
      { path: 'consent', message: 'Confirm that these people agreed to be called by you.' },
    ]);
  }
}

export async function listCampaigns(tenantId) {
  const [campaigns, counts] = await Promise.all([
    prisma.callCampaign.findMany({ where: { tenantId, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.phoneCall.groupBy({ by: ['campaignId', 'status'], where: { tenantId, campaignId: { not: null } }, _count: { _all: true } }),
  ]);
  const converted = await prisma.phoneCall.groupBy({
    by: ['campaignId'],
    where: { tenantId, campaignId: { not: null }, converted: true },
    _count: { _all: true },
  });
  const won = new Map(converted.map((row) => [row.campaignId, row._count._all]));
  return campaigns.map((campaign) => {
    const mine = counts.filter((row) => row.campaignId === campaign.id);
    const total = mine.reduce((sum, row) => sum + row._count._all, 0);
    const waiting = mine
      .filter((row) => ['QUEUED', ...LIVE_STATUSES].includes(row.status))
      .reduce((sum, row) => sum + row._count._all, 0);
    return { ...campaign, total, done: total - waiting, converted: won.get(campaign.id) ?? 0 };
  });
}

async function requireCampaign(tenantId, id) {
  const campaign = await prisma.callCampaign.findFirst({ where: { id, tenantId, deletedAt: null } });
  if (!campaign) throw new NotFoundError('Campaign');
  return campaign;
}

export async function createCampaign(tenantId, { name, purpose, brief, startAt }) {
  const agent = await requireCallingAgent(tenantId);
  return prisma.callCampaign.create({
    data: { tenantId, callingAgentId: agent.id, name, purpose, brief: brief ?? '', startAt: startAt ?? null },
  });
}

/** Change a campaign. A new start time moves everybody who has not been called yet. */
export async function updateCampaign(tenantId, id, patch) {
  await requireCampaign(tenantId, id);
  await prisma.callCampaign.update({ where: { id }, data: patch });
  if (patch.startAt !== undefined) {
    await prisma.phoneCall.updateMany({
      where: { tenantId, campaignId: id, status: 'QUEUED', attempt: 0 },
      data: { scheduledAt: patch.startAt ?? new Date() },
    });
  }
  return getCampaign(tenantId, id);
}

export async function getCampaign(tenantId, id) {
  await requireCampaign(tenantId, id);
  return (await listCampaigns(tenantId)).find((campaign) => campaign.id === id);
}

/** Put people on a campaign. Bad numbers, repeats and do-not-call are reported, not dialled. */
export async function addContacts(tenantId, campaignId, contacts, userId) {
  const agent = await requireCallingAgent(tenantId);
  const campaign = await requireCampaign(tenantId, campaignId);
  const existing = await prisma.phoneCall.findMany({ where: { campaignId }, select: { phone: true } });
  const { rows, skipped } = await prepareContacts(agent, contacts, new Set(existing.map((row) => row.phone)));
  if (existing.length + rows.length > CALL_LIMITS.contactsPerCampaign) {
    throw new ConflictError(`A campaign holds at most ${CALL_LIMITS.contactsPerCampaign.toLocaleString('en-IN')} people.`);
  }
  if (rows.length > 0) {
    await prisma.phoneCall.createMany({
      data: rows.map((row) => ({
        ...row,
        tenantId,
        callingAgentId: agent.id,
        campaignId,
        scheduledAt: campaign.startAt ?? new Date(),
        createdById: userId ?? null,
      })),
    });
    // More people on a finished campaign means it is not finished.
    if (campaign.status === 'COMPLETED') {
      await prisma.callCampaign.update({ where: { id: campaignId }, data: { status: 'PAUSED' } });
    }
  }
  return { added: rows.length, skipped };
}

async function prepareContacts(agent, contacts, already = new Set()) {
  const blocked = new Set(
    (await prisma.doNotCall.findMany({ where: { tenantId: agent.tenantId }, select: { phone: true } })).map((row) => row.phone),
  );
  const seen = new Set(already);
  const rows = [];
  const skipped = [];
  for (const contact of contacts) {
    const skip = (reason) => skipped.push({ phone: String(contact.phone).slice(0, 30), name: contact.name ?? null, reason });
    let phone;
    try {
      phone = normalisePhone(contact.phone);
    } catch {
      skip('Not a phone number');
      continue;
    }
    if (blocked.has(phone)) skip('On the do-not-call list');
    else if (!agent.allowedPrefixes.some((prefix) => phone.startsWith(prefix))) skip('Calls to this country are not switched on');
    else if (seen.has(phone)) skip('Already on the list');
    else {
      seen.add(phone);
      rows.push({ phone, contactName: contact.name || null, context: contact.context ?? {} });
    }
  }
  return { rows, skipped };
}

export async function setCampaignStatus(tenantId, id, { status, consent }, userId) {
  const campaign = await requireCampaign(tenantId, id);
  const agent = await requireCallingAgent(tenantId);
  if (status === 'RUNNING') {
    if (!campaign.consentAt) assertConsent(consent);
    const { canCall, steps } = await readiness(tenantId, agent);
    if (!canCall) {
      throw new InvalidStateError(`Not ready to call yet: ${steps.filter((step) => !step.ok).map((step) => step.label.toLowerCase()).join(', ')}.`);
    }
    const waiting = await prisma.phoneCall.count({ where: { campaignId: id, status: 'QUEUED' } });
    if (waiting === 0) throw new InvalidStateError('There is nobody left to call. Add people first.');
  }
  const updated = await prisma.callCampaign.update({
    where: { id },
    data: {
      status,
      ...(status === 'RUNNING' && !campaign.consentAt ? { consentAt: new Date(), consentById: userId ?? null } : {}),
    },
  });
  await recordAudit({
    action: status === 'RUNNING' ? 'calling.campaign_started' : 'calling.campaign_paused',
    entityType: 'CallCampaign',
    entityId: id,
    tenantId,
    after: { status, consentConfirmed: Boolean(updated.consentAt) },
  });
  return updated;
}

/** Remove a campaign. People not yet called are taken off; finished calls stay on record. */
export async function deleteCampaign(tenantId, id) {
  await requireCampaign(tenantId, id);
  await prisma.$transaction([
    prisma.phoneCall.updateMany({ where: { campaignId: id, tenantId, status: 'QUEUED' }, data: { status: 'CANCELLED', endedAt: new Date() } }),
    prisma.callCampaign.update({ where: { id }, data: { deletedAt: new Date(), status: 'COMPLETED' } }),
  ]);
  return { id, deleted: true };
}

/** One call to one person, outside any campaign. */
export async function callOne(tenantId, { phone, name, context, scheduledAt, consent }, userId) {
  assertConsent(consent);
  const agent = await requireCallingAgent(tenantId);
  const { canCall, steps } = await readiness(tenantId, agent);
  if (!canCall) {
    throw new InvalidStateError(`Not ready to call yet: ${steps.filter((step) => !step.ok).map((step) => step.label.toLowerCase()).join(', ')}.`);
  }
  const { rows, skipped } = await prepareContacts(agent, [{ phone, name, context }]);
  if (rows.length === 0) throw new ValidationError([{ path: 'phone', message: skipped[0].reason }], skipped[0].reason);
  return prisma.phoneCall.create({
    data: { ...rows[0], tenantId, callingAgentId: agent.id, scheduledAt: scheduledAt ?? new Date(), createdById: userId ?? null },
  });
}

// =============================================================================
//  Calls: the list, one call, and marking what came of it
// =============================================================================

export async function listCalls(tenantId, { status, outcome, campaignId, converted, q, direction, limit = 50, offset = 0 } = {}) {
  const where = {
    tenantId,
    ...(status ? { status } : {}),
    ...(outcome ? { outcome } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(converted !== undefined ? { converted } : {}),
    direction: direction ?? { not: 'TEST' },
    ...(q ? { OR: [{ contactName: { contains: q, mode: 'insensitive' } }, { phone: { contains: q.replace(/[^\d+]/g, '') || q } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.phoneCall.findMany({
      where,
      orderBy: [{ startedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      take: limit,
      skip: offset,
      omit: { transcript: true },
      include: { campaign: { select: { id: true, name: true } } },
    }),
    prisma.phoneCall.count({ where }),
  ]);
  return { calls: rows, total };
}

async function requireCall(tenantId, id) {
  const call = await prisma.phoneCall.findFirst({
    where: { id, tenantId },
    include: { campaign: { select: { id: true, name: true, purpose: true, brief: true } } },
  });
  if (!call) throw new NotFoundError('Call');
  return call;
}

export const getCall = requireCall;

/** A person's own judgement of a call. It wins over the AI's, for good. */
export async function markCall(tenantId, id, { outcome, converted, notes }) {
  const call = await requireCall(tenantId, id);
  const judged = outcome !== undefined || converted !== undefined;
  const nextOutcome = outcome ?? (converted === true ? 'CONVERTED' : call.outcome);
  const updated = await prisma.phoneCall.update({
    where: { id },
    data: {
      ...(judged ? { outcome: nextOutcome, outcomeBy: 'HUMAN', converted: converted ?? (outcome ? outcome === 'CONVERTED' : call.converted) } : {}),
      ...(notes !== undefined ? { notes: notes || null } : {}),
    },
    include: { campaign: { select: { id: true, name: true } } },
  });
  if (nextOutcome === 'DO_NOT_CALL' && judged && call.phone) await addDoNotCall(tenantId, call.phone, 'Marked on a call');
  return updated;
}

/** Take a waiting call off, or hang up a live one. */
export async function cancelCall(tenantId, id) {
  const call = await requireCall(tenantId, id);
  if (call.status === 'QUEUED') {
    return prisma.phoneCall.update({ where: { id }, data: { status: 'CANCELLED', endedAt: new Date(), endReason: 'cancelled' } });
  }
  if (!LIVE_STATUSES.includes(call.status)) throw new InvalidStateError('That call is already over.');
  const agent = await requireCallingAgent(tenantId);
  const account = phoneAccount(agent);
  // The provider's "completed" callback closes it, with the real duration.
  if (account && call.providerCallId) await hangUp(account, call.providerCallId);
  return prisma.phoneCall.update({ where: { id }, data: { endReason: 'hung_up_by_team' } });
}

export async function callRecording(tenantId, id) {
  const call = await requireCall(tenantId, id);
  const account = phoneAccount(await requireCallingAgent(tenantId));
  if (!call.recordingSid || !account) throw new NotFoundError('Recording');
  return fetchRecording(account, call.recordingSid);
}

export const listDoNotCall = (tenantId) =>
  prisma.doNotCall.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 1000 });

/** Never call this number again — and take it off anything waiting. */
export async function addDoNotCall(tenantId, value, reason) {
  const phone = normalisePhone(value);
  return runAsSystem('add to the do-not-call list', async () => {
    const row = await prisma.doNotCall.upsert({
      where: { tenantId_phone: { tenantId, phone } },
      create: { tenantId, phone, reason: reason ?? null },
      update: {},
    });
    await prisma.phoneCall.updateMany({
      where: { tenantId, phone, status: 'QUEUED' },
      data: { status: 'CANCELLED', endedAt: new Date(), endReason: 'do_not_call' },
    });
    return row;
  });
}

export async function removeDoNotCall(tenantId, id) {
  const row = await prisma.doNotCall.findFirst({ where: { id, tenantId } });
  if (!row) throw new NotFoundError('Number');
  await prisma.doNotCall.delete({ where: { id } });
  return { id, removed: true };
}

// =============================================================================
//  Test calls: the same brain, without a phone
// =============================================================================

export async function startTest(tenantId, { name, context, campaignId }) {
  const agent = await requireCallingAgent(tenantId);
  if (campaignId) await requireCampaign(tenantId, campaignId);
  const opening = openingFor(agent, name);
  const now = new Date();
  const call = await prisma.phoneCall.create({
    data: {
      tenantId,
      callingAgentId: agent.id,
      campaignId: campaignId ?? null,
      direction: 'TEST',
      contactName: name || null,
      context: context ?? {},
      status: 'IN_PROGRESS',
      startedAt: now,
      answeredAt: now,
      transcript: [{ role: 'agent', text: opening, at: now.toISOString() }],
    },
  });
  return { id: call.id, say: opening, language: agent.language, voice: voiceFor(agent.language, agent.voice) };
}

export async function sayInTest(tenantId, id, text) {
  const call = await requireCall(tenantId, id);
  if (call.direction !== 'TEST' || call.status !== 'IN_PROGRESS') throw new InvalidStateError('That test call is over.');
  if (call.transcript.length >= CALL_LIMITS.turns * 2) throw new InvalidStateError('That test call is long enough. Start another.');
  const agent = await requireCallingAgent(tenantId);
  const turn = await nextTurn({ agent, campaign: call.campaign, call, said: text });
  const say = turn.say || callLine(agent, 'reprompt');
  await keepTurn(call, { said: text, say, turn });
  return { say, action: turn.action, collected: { ...call.collected, ...turn.collected } };
}

export async function endTest(tenantId, id) {
  const call = await requireCall(tenantId, id);
  if (call.direction !== 'TEST') throw new NotFoundError('Call');
  if (call.status !== 'IN_PROGRESS') return call;
  const endedAt = new Date();
  await prisma.phoneCall.update({
    where: { id },
    data: { status: 'COMPLETED', endedAt, durationSeconds: Math.round((endedAt - call.startedAt) / 1000) },
  });
  await review(id);
  return requireCall(tenantId, id);
}

/** Add one exchange to the record, with what it cost. */
export async function keepTurn(call, { said, say, turn }) {
  const at = new Date().toISOString();
  return prisma.phoneCall.update({
    where: { id: call.id },
    data: {
      transcript: [...call.transcript, { role: 'contact', text: said, at }, { role: 'agent', text: say, at }],
      collected: { ...call.collected, ...turn.collected },
      silentTurns: 0,
      tokensIn: { increment: turn.tokensIn },
      tokensOut: { increment: turn.tokensOut },
      aiCost: { increment: turn.aiCost },
    },
  });
}

/** After a call: summary, outcome, what was learned. A person's mark is never overwritten. */
export async function review(callId) {
  return runAsSystem('review a finished call', async () => {
    const call = await prisma.phoneCall.findUnique({ where: { id: callId }, include: { callingAgent: true, campaign: true } });
    if (!call) return;
    const spoke = call.transcript.some((turn) => turn.role === 'contact');
    if (!spoke) {
      await prisma.phoneCall.updateMany({ where: { id: callId, outcomeBy: null }, data: { outcome: 'NO_CONVERSATION', outcomeBy: 'AI' } });
      return;
    }
    try {
      const result = await withMetering(
        {
          tenantId: call.tenantId,
          agentId: call.callingAgent?.agentId,
          feature: 'CALLING',
          channel: 'phone',
          actorType: 'SYSTEM',
          resourceType: 'phone_call',
          resourceId: call.id,
        },
        () => reviewCall({ agent: call.callingAgent, campaign: call.campaign, call }),
      );
      await prisma.phoneCall.update({
        where: { id: callId },
        data: {
          summary: result.summary,
          sentiment: result.sentiment,
          callbackNote: result.callbackNote,
          collected: { ...call.collected, ...result.collected },
          tokensIn: { increment: result.tokensIn },
          tokensOut: { increment: result.tokensOut },
          aiCost: { increment: result.aiCost },
        },
      });
      await prisma.phoneCall.updateMany({
        where: { id: callId, outcomeBy: null },
        data: { outcome: result.outcome, converted: result.converted, outcomeBy: 'AI' },
      });
      if (result.outcome === 'DO_NOT_CALL' && call.phone && call.direction !== 'TEST') {
        await addDoNotCall(call.tenantId, call.phone, 'Asked on a call');
      }
    } catch (error) {
      // The transcript is safe; only the judgement is missing, and a person can give it.
      log.warn({ err: error, callId }, 'Could not review a call');
    }
  });
}

// =============================================================================
//  The dashboard
// =============================================================================

const REACHED = ['COMPLETED', 'IN_PROGRESS'];

export async function dashboard(tenantId, { days = 30 } = {}) {
  const agent = await findCallingAgent(tenantId);
  if (!agent) return { agent: null };
  const since = new Date(Date.now() - days * 86_400_000);
  const [ready, calls, live, waiting, recent, sources] = await Promise.all([
    readiness(tenantId, agent),
    prisma.phoneCall.findMany({
      where: { tenantId, direction: { not: 'TEST' }, startedAt: { gte: since } },
      select: { status: true, outcome: true, converted: true, durationSeconds: true, billedMinutes: true, startedAt: true, sentiment: true },
      orderBy: { startedAt: 'desc' },
      take: 20_000,
    }),
    prisma.phoneCall.findMany({
      where: { tenantId, status: { in: LIVE_STATUSES }, direction: { not: 'TEST' } },
      omit: { transcript: true },
      orderBy: { startedAt: 'desc' },
      take: 20,
    }),
    prisma.phoneCall.count({ where: { tenantId, status: 'QUEUED' } }),
    listCalls(tenantId, { limit: 8 }),
    prisma.dataSource.count({ where: { tenantId, agentId: agent.agentId, deletedAt: null, status: 'INDEXED' } }),
  ]);

  const count = (test) => calls.filter(test).length;
  const reached = calls.filter((call) => REACHED.includes(call.status));
  const talk = reached.reduce((sum, call) => sum + call.durationSeconds, 0);
  const tally = (key) => {
    const totals = {};
    for (const call of calls) if (call[key]) totals[call[key]] = (totals[call[key]] ?? 0) + 1;
    return totals;
  };

  const dayOf = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: agent.timezone }).format(date);
  const byDay = new Map();
  for (let i = days - 1; i >= 0; i -= 1) byDay.set(dayOf(new Date(Date.now() - i * 86_400_000)), { calls: 0, answered: 0, converted: 0 });
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, calls: 0, answered: 0 }));
  for (const call of calls) {
    const answered = REACHED.includes(call.status);
    const day = byDay.get(dayOf(call.startedAt));
    if (day) {
      day.calls += 1;
      if (answered) day.answered += 1;
      if (call.converted) day.converted += 1;
    }
    const slot = byHour[localTime(agent, call.startedAt).hour];
    slot.calls += 1;
    if (answered) slot.answered += 1;
  }

  return {
    agent: presentAgent(agent),
    readiness: ready,
    trainedSources: sources,
    days,
    totals: {
      calls: calls.length,
      answered: reached.length,
      answerRate: calls.length ? Math.round((reached.length / calls.length) * 100) : null,
      converted: count((call) => call.converted === true),
      conversionRate: reached.length ? Math.round((count((call) => call.converted === true) / reached.length) * 100) : null,
      averageSeconds: reached.length ? Math.round(talk / reached.length) : null,
      minutes: calls.reduce((sum, call) => sum + call.billedMinutes, 0),
      waiting,
      live: live.length,
    },
    outcomes: tally('outcome'),
    statuses: tally('status'),
    sentiments: tally('sentiment'),
    daily: [...byDay].map(([date, value]) => ({ date, ...value })),
    hourly: byHour,
    live,
    recent: recent.calls,
  };
}
