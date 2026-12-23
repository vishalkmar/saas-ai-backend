/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import { createHmac, randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setVersionLegacy, versionData } from '../helpers/plan-version.js';

/**
 * The calling agent (2026-12-21), end to end: set up, trained apart from the
 * chat agents, gated until approved, dialled, spoken to turn by turn over
 * signed webhooks, billed once, judged, and controlled by staff.
 *
 * The phone provider is a fake that records what it was asked and signs its
 * webhooks exactly as the real one does; the model is scripted. Everything
 * between them — routes, signatures, limits, the database — is real.
 */

const brain = vi.hoisted(() => ({ script: [], seen: [] }));
vi.mock('../../src/lib/llm.js', async (original) => ({
  ...(await original()),
  llmCapability: () => ({ available: true, models: ['test'] }),
  complete: vi.fn(async ({ messages }) => {
    brain.seen.push(messages);
    const next = brain.script.shift();
    if (next instanceof Error) throw next;
    const text = typeof next === 'string' ? next : JSON.stringify(next ?? { say: 'Okay.', action: 'continue' });
    return { text, model: 'test', tokensIn: 100, tokensOut: 20, latencyMs: 1, tried: ['test'], finishReason: 'stop' };
  }),
}));
vi.mock('../../src/lib/embeddings.js', async () => {
  const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
  return fakeEmbeddingModule();
});

const { createApp } = await import('../../src/app.js');
const { env } = await import('../../src/config/env.js');
const { CALL_LANGUAGES } = await import('../../src/config/calling.js');
const { hashPassword } = await import('../../src/lib/crypto.js');
const { prisma } = await import('../../src/lib/prisma.js');
const { runAsSystem } = await import('../../src/lib/tenant-scope.js');
const { forgetEntitlements } = await import('../../src/services/entitlement.service.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');
const { __setPublicAddressForTests, normalisePhone, withinHours } = await import('../../src/services/calling.service.js');
const { dispatchCalls } = await import('../../src/services/calling-line.service.js');
const { cleanCollected, readJson } = await import('../../src/services/calling-brain.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const SID = `AC${'a1'.repeat(16)}`;
const TOKEN = 'the-workspaces-own-token';
const FROM = '+918000000001';
const f = {};
const phone = { calls: [], hungUp: [], refuse: null };

const as = (token) =>
  Object.fromEntries(
    ['get', 'post', 'put', 'patch', 'delete'].map((method) => [
      method,
      (path) => request(app)[method](`/v1${path}`).set('Authorization', `Bearer ${token}`),
    ]),
  );
const system = (fn) => runAsSystem('calling test', fn);
const theCall = (id) => system(() => prisma.phoneCall.findUnique({ where: { id } }));
const setAgent = (data) => system(() => prisma.callingAgent.update({ where: { tenantId: f.tenant.id }, data }));

/** A webhook as the provider sends it: form fields, signed with the account's token. */
function webhook(path, fields, { token = TOKEN } = {}) {
  const url = `${env.API_PUBLIC_URL}/v1/voice/agent${path}`;
  const signature = createHmac('sha1', token)
    .update(Object.keys(fields).sort().reduce((all, key) => all + key + fields[key], url), 'utf8')
    .digest('base64');
  return request(app).post(`/v1/voice/agent${path}`).type('form').set('X-Twilio-Signature', signature).send(fields);
}

const realFetch = globalThis.fetch;
function fakeProvider(url, options = {}) {
  const address = String(url);
  if (!address.startsWith('https://api.twilio.com/')) return realFetch(url, options);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const auth = Buffer.from(String(options.headers?.authorization).replace('Basic ', ''), 'base64').toString();
  if (auth !== `${SID}:${TOKEN}`) return json({ code: 20003, message: 'Authenticate' }, 401);
  if (address.endsWith('/Calls.json')) {
    if (phone.refuse) return json(phone.refuse, 400);
    const sid = `CA${randomBytes(16).toString('hex')}`;
    phone.calls.push({ sid, ...Object.fromEntries(options.body) });
    return json({ sid }, 201);
  }
  const hangup = /\/Calls\/(CA\w+)\.json$/.exec(address);
  if (hangup) {
    phone.hungUp.push(hangup[1]);
    return json({ sid: hangup[1] });
  }
  if (address.includes('IncomingPhoneNumbers')) {
    const mine = address.includes(encodeURIComponent(FROM));
    return json({ incoming_phone_numbers: mine ? [{ phone_number: FROM, capabilities: { voice: true } }] : [] });
  }
  if (address.includes('OutgoingCallerIds')) return json({ outgoing_caller_ids: [] });
  return json({ status: 'active', type: 'Full' });
}

/**
 * The call once the dialler is done with it. Another run may be the one that
 * dials: a finished call frees a line and starts the dialler by itself.
 */
async function rung(id) {
  let call = await theCall(id);
  for (let i = 0; i < 40 && (call.status === 'QUEUED' || (call.status === 'DIALING' && !call.providerCallId)); i += 1) {
    await new Promise((done) => {
      setTimeout(done, 25);
    });
    call = await theCall(id);
  }
  return call;
}

/** Put one person in the queue and let the dialler ring them. */
async function ring({ number = `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, ...data } = {}) {
  const agent = await system(() => prisma.callingAgent.findUnique({ where: { tenantId: f.tenant.id } }));
  const row = await system(() =>
    prisma.phoneCall.create({ data: { tenantId: f.tenant.id, callingAgentId: agent.id, phone: number, contactName: 'Ravi', ...data } }),
  );
  await dispatchCalls({ tenantId: f.tenant.id });
  const call = await rung(row.id);
  return { id: row.id, sid: call.providerCallId, call };
}

beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(async (...args) => fakeProvider(...args)));
  __setPublicAddressForTests(true);
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await system(async () => {
    f.plan = await prisma.plan.create({ data: { key: `call-plan-${suffix}`, name: 'Calls', currency: 'INR' } });
    f.version = await prisma.planVersion.create({
      data: versionData({ planId: f.plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000, monthlyCallMinutes: 100, features: {} }), include: { limits: true },
    });
    for (const key of ['tenant', 'other']) {
      f[key] = await prisma.tenant.create({
        data: { slug: `call-${key}-${suffix}`, name: `Call ${key}`, status: 'ACTIVE', contactEmail: `${key}-${suffix}@test.dev`, activatedAt: new Date() },
      });
      await prisma.subscription.create({
        data: {
          tenantId: f[key].id,
          planId: f.plan.id,
          planVersionId: f.version.id,
          status: 'ACTIVE',
          amountMinor: 100_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });
    }
    const person = (tenantId, who, role) =>
      prisma.tenantUser.create({
        data: { tenantId, email: `call-${who}-${suffix}@test.dev`, passwordHash, firstName: who, lastName: 'T', role, status: 'ACTIVE' },
      });
    f.owner = await person(f.tenant.id, 'owner', 'OWNER');
    f.developer = await person(f.tenant.id, 'dev', 'DEVELOPER');
    f.otherOwner = await person(f.other.id, 'other', 'OWNER');
    await prisma.agent.create({ data: { tenantId: f.tenant.id, name: 'Chat AI', slug: 'chat-ai', isDefault: true } });
    f.staff = await prisma.adminStaff.create({
      data: { email: `call-admin-${suffix}@test.dev`, passwordHash, firstName: 'A', lastName: 'D', role: 'SUPER_ADMIN', status: 'ACTIVE' },
    });
  });
  for (const who of ['owner', 'developer', 'otherOwner']) {
    f[`${who}Token`] = (await request(app).post('/v1/auth/login').send({ email: f[who].email, password: PASSWORD })).body.accessToken;
  }
  f.adminToken = (await request(app).post('/v1/auth/admin/login').send({ login: f.staff.email, password: PASSWORD })).body.accessToken;
}, 60_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  __setPublicAddressForTests(false);
  await system(async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [f.tenant?.id, f.other?.id].filter(Boolean) } } });
    await prisma.planVersion.deleteMany({ where: { planId: f.plan?.id } });
    await prisma.plan.deleteMany({ where: { id: f.plan?.id } });
    await prisma.session.deleteMany({ where: { adminStaffId: f.staff?.id } });
    await prisma.adminStaff.deleteMany({ where: { id: f.staff?.id } });
  });
});

beforeEach(() => {
  brain.script = [];
  brain.seen = [];
  phone.calls = [];
  phone.hungUp = [];
  phone.refuse = null;
});

// -----------------------------------------------------------------------------

describe('setting it up', () => {
  it('starts with no agent, and offers languages, accents and voices', async () => {
    const res = await as(f.ownerToken).get('/calling/agent');
    expect(res.body.data.agent).toBeNull();
    const hindi = res.body.data.options.languages.find((language) => language.id === 'hi-IN');
    expect(hindi.voices.map((voice) => voice.gender)).toEqual(expect.arrayContaining(['female', 'male']));
  });

  it('is one per workspace, and only an Owner sets it up', async () => {
    const body = { name: 'Asha', companyName: 'Acme Travels', language: 'hi-IN', opening: 'क्या आप घूमने जाना चाहते हैं?' };
    expect((await as(f.developerToken).post('/calling/agent').send(body)).status).toBe(403);
    const made = await as(f.ownerToken).post('/calling/agent').send(body);
    expect(made.status).toBe(201);
    // Who is calling, and that it is automated, before anything they wrote.
    expect(made.body.data.firstWords).toMatch(/Asha.*Acme Travels.*ऑटोमेटेड असिस्टेंट.*घूमने/);
    expect((await as(f.ownerToken).post('/calling/agent').send(body)).status).toBe(409);
  });

  it('keeps its knowledge out of the chat agents, their limit and the public API', async () => {
    const chat = (await as(f.ownerToken).get('/ai-agents')).body.data.agents;
    expect(chat.map((agent) => agent.name)).toEqual(['Chat AI']);
    const { agentId } = (await as(f.ownerToken).get('/calling/agent')).body.data.agent;
    expect((await as(f.ownerToken).delete(`/ai-agents/${agentId}`)).status).toBe(404);
    const overview = (await as(f.ownerToken).get('/tenant/overview?days=30')).body.data.agents;
    expect(overview.list.map((agent) => agent.name)).toEqual(['Chat AI']);
    expect(overview.calling.id).toBe(agentId);
  });

  it('never leaves a voice in the wrong language', async () => {
    const res = await as(f.ownerToken).patch('/calling/agent').send({ language: 'ta-IN' });
    expect(CALL_LANGUAGES['ta-IN'].voices.map((voice) => voice.id)).toContain(res.body.data.voice);
    await as(f.ownerToken).patch('/calling/agent').send({ language: 'hi-IN', voice: 'Polly.Kajal-Neural' });
  });

  it('refuses calling hours in the night', async () => {
    expect((await as(f.ownerToken).patch('/calling/agent').send({ windowStart: 6 })).status).toBe(422);
    expect((await as(f.ownerToken).patch('/calling/agent').send({ windowStart: 18, windowEnd: 12 })).status).toBe(422);
  });
});

describe('a test call', () => {
  it('talks, remembers what it learned, and is reviewed — with no phone and no minutes', async () => {
    const started = await as(f.ownerToken).post('/calling/tests').send({ name: 'Ravi', context: { trip: 'Goa' } });
    expect(started.status).toBe(201);
    expect(started.body.data.say).toContain('Ravi');
    const { id } = started.body.data;

    brain.script = [{ say: 'कितने लोग जाएंगे?', action: 'continue', collected: { trip: 'Goa' } }];
    const turn = await as(f.ownerToken).post(`/calling/tests/${id}/say`).send({ text: 'हाँ, गोवा जाना है' });
    expect(turn.body.data).toMatchObject({ say: 'कितने लोग जाएंगे?', action: 'continue', collected: { trip: 'Goa' } });
    // It was told about this person and what they said.
    const prompt = JSON.stringify(brain.seen[0]);
    expect(prompt).toContain('trip: Goa');
    expect(prompt).toContain('गोवा जाना है');

    brain.script = [{ summary: 'Wants Goa.', outcome: 'INTERESTED', converted: false, sentiment: 'positive', collected: { people: '4' } }];
    const ended = await as(f.ownerToken).post(`/calling/tests/${id}/end`).send({});
    expect(ended.body.data).toMatchObject({ status: 'COMPLETED', outcome: 'INTERESTED', summary: 'Wants Goa.', billedMinutes: 0 });
    expect(ended.body.data.collected).toEqual({ trip: 'Goa', people: '4' });
    // Tests are not calls: they never count in the list or the dashboard.
    expect((await as(f.ownerToken).get('/calling/calls')).body.data.total).toBe(0);
  });
});

describe('before a real phone may ring', () => {
  it('checks the phone account before keeping it, and never shows its token', async () => {
    const bad = await as(f.ownerToken).put('/calling/phone').send({ accountSid: SID, authToken: 'wrong', fromNumber: FROM });
    expect(bad.status).toBe(422);
    expect(bad.body.error.message).toMatch(/Account SID or Auth Token/);
    const notMine = await as(f.ownerToken).put('/calling/phone').send({ accountSid: SID, authToken: TOKEN, fromNumber: '+918000000009' });
    expect(notMine.body.error.message).toMatch(/not a number of this/);

    const good = await as(f.ownerToken).put('/calling/phone').send({ accountSid: SID, authToken: TOKEN, fromNumber: FROM });
    expect(good.status).toBe(200);
    expect(JSON.stringify(good.body)).not.toContain(TOKEN);
    const row = await system(() => prisma.callingAgent.findUnique({ where: { tenantId: f.tenant.id } }));
    expect(row.authToken).not.toContain(TOKEN);
  });

  it('will not call until our staff approve, whatever the customer switches on', async () => {
    await as(f.ownerToken).patch('/calling/agent').send({ status: 'ACTIVE' });
    const call = { phone: '9876543210', consent: true };
    const refused = await as(f.ownerToken).post('/calling/calls').send(call);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/real calls approved/);

    await as(f.ownerToken).post('/calling/approval').send({});
    const seen = await as(f.adminToken).get('/admin/calling');
    const mine = seen.body.data.workspaces.find((row) => row.tenant.id === f.tenant.id);
    expect(mine.controls.approval).toBe('PENDING');
    expect((await as(f.ownerToken).get('/admin/calling')).status).toBe(401);

    const approved = await as(f.adminToken).patch(`/admin/calling/tenants/${f.tenant.id}`).send({ approval: 'APPROVED' });
    expect(approved.status).toBe(200);
    // Every hour of every day, so the rest of this file can run at night.
    await setAgent({ windowStart: 9, windowEnd: 21, days: [0, 1, 2, 3, 4, 5, 6], timezone: openZone() });
    expect((await as(f.ownerToken).get('/calling/agent')).body.data.readiness.canCall).toBe(true);
  });

  it('needs to be told these people agreed to be called', async () => {
    const res = await as(f.ownerToken).post('/calling/calls').send({ phone: '9876543210', consent: false });
    expect(res.status).toBe(422);
    expect(phone.calls).toEqual([]);
  });
});

/** A time zone in which it is the middle of the day right now. */
function openZone() {
  return Array.from({ length: 24 }, (_, i) => `Etc/GMT${i - 12 >= 0 ? '+' : ''}${i - 12}`).find((timeZone) => {
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
    return hour >= 12 && hour <= 16;
  });
}

describe('a real call', () => {
  it('rings, introduces itself, listens, answers, ends, bills once and is judged', async () => {
    const { id, sid, call } = await ring();
    expect(call.status).toBe('DIALING');
    expect(phone.calls[0]).toMatchObject({ From: FROM, TimeLimit: '300', MachineDetection: 'Enable' });
    expect(phone.calls[0].Url).toBe(`${env.API_PUBLIC_URL}/v1/voice/agent/calls/${id}/answer`);

    const answer = await webhook(`/calls/${id}/answer`, { CallSid: sid, AnsweredBy: 'human' });
    expect(answer.type).toBe('text/xml');
    expect(answer.text).toContain('<Gather input="speech" language="hi-IN"');
    expect(answer.text).toContain('Polly.Kajal-Neural');
    expect(answer.text).toContain('नमस्ते Ravi');

    brain.script = [{ say: 'बहुत बढ़िया <b> & "ठीक"', action: 'continue', collected: { date: 'Friday' } }];
    const turn = await webhook(`/calls/${id}/turn`, { CallSid: sid, SpeechResult: 'शुक्रवार को', Confidence: '0.9' });
    // Whatever the model says is text on the line, never markup.
    expect(turn.text).toContain('&lt;b&gt; &amp; &quot;ठीक&quot;');

    brain.script = [{ say: 'धन्यवाद, बुक हो गया।', action: 'end' }];
    const last = await webhook(`/calls/${id}/turn`, { CallSid: sid, SpeechResult: 'हाँ, बुक कर दो' });
    expect(last.text).toContain('<Hangup />');

    brain.script = [{ summary: 'Booked for Friday.', outcome: 'CONVERTED', converted: true, sentiment: 'positive', collected: {} }];
    const done = { CallSid: sid, CallStatus: 'completed', CallDuration: '61' };
    expect((await webhook(`/calls/${id}/status`, done)).status).toBe(204);
    // Providers repeat themselves.
    await webhook(`/calls/${id}/status`, done);

    const finished = await theCall(id);
    expect(finished).toMatchObject({ status: 'COMPLETED', durationSeconds: 61, billedMinutes: 2, outcome: 'CONVERTED', converted: true, outcomeBy: 'AI' });
    expect(finished.collected).toEqual({ date: 'Friday' });
    expect(finished.transcript).toHaveLength(5);
    expect(finished.tokensIn).toBe(300);
    const metered = await system(() => prisma.usageRecord.findMany({ where: { tenantId: f.tenant.id, metric: 'CALL_MINUTES' } }));
    expect(metered.map((row) => row.quantity)).toEqual([2]);
  });

  it('refuses a webhook that is unsigned, signed by another account, or about another call', async () => {
    const { id, sid } = await ring();
    const path = `/v1/voice/agent/calls/${id}/answer`;
    expect((await request(app).post(path).type('form').send({ CallSid: sid })).status).toBe(403);
    expect((await webhook(`/calls/${id}/answer`, { CallSid: sid }, { token: 'another-account' })).status).toBe(403);
    const confused = await webhook(`/calls/${id}/answer`, { CallSid: `CA${'0'.repeat(32)}`, AnsweredBy: 'human' });
    expect(confused.text).toContain('<Hangup />');
    expect((await theCall(id)).status).toBe('DIALING');
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'canceled' });
  });

  it('says it again once when it hears nothing, then lets them go', async () => {
    const { id, sid } = await ring();
    await webhook(`/calls/${id}/answer`, { CallSid: sid, AnsweredBy: 'human' });
    expect((await webhook(`/calls/${id}/turn`, { CallSid: sid })).text).toContain('<Gather');
    expect((await webhook(`/calls/${id}/turn`, { CallSid: sid })).text).toContain('<Hangup />');
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'completed', CallDuration: '20' });
    expect((await theCall(id)).outcome).toBe('NO_CONVERSATION');
  });

  it('survives the model failing mid-call', async () => {
    const { id, sid } = await ring();
    await webhook(`/calls/${id}/answer`, { CallSid: sid, AnsweredBy: 'human' });
    brain.script = [new Error('model down')];
    const turn = await webhook(`/calls/${id}/turn`, { CallSid: sid, SpeechResult: 'hello?' });
    expect(turn.status).toBe(200);
    expect(turn.text).toContain('<Gather');
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'completed', CallDuration: '5' });
  });

  it('tries again later when nobody answers, and stops at the limit', async () => {
    const { id, sid } = await ring();
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'no-answer', CallDuration: '0' });
    const waiting = await theCall(id);
    expect(waiting).toMatchObject({ status: 'QUEUED', attempt: 1, providerCallId: null });
    expect(waiting.scheduledAt.getTime()).toBeGreaterThan(Date.now() + 100 * 60_000);

    await system(() => prisma.phoneCall.update({ where: { id }, data: { scheduledAt: new Date() } }));
    await dispatchCalls({ tenantId: f.tenant.id });
    const second = await rung(id);
    await webhook(`/calls/${id}/status`, { CallSid: second.providerCallId, CallStatus: 'busy' });
    expect(await theCall(id)).toMatchObject({ status: 'BUSY', attempt: 2 });
  });

  it('leaves a message on an answering machine only if there is one to leave', async () => {
    const first = await ring();
    const silent = await webhook(`/calls/${first.id}/answer`, { CallSid: first.sid, AnsweredBy: 'machine_start' });
    expect(silent.text).not.toContain('<Say');
    await webhook(`/calls/${first.id}/status`, { CallSid: first.sid, CallStatus: 'completed', CallDuration: '4' });
    await system(() => prisma.phoneCall.update({ where: { id: first.id }, data: { status: 'CANCELLED' } }));

    await setAgent({ voicemailMessage: 'कृपया हमें वापस कॉल करें।' });
    const second = await ring();
    expect(phone.calls.at(-1).MachineDetection).toBe('DetectMessageEnd');
    const left = await webhook(`/calls/${second.id}/answer`, { CallSid: second.sid, AnsweredBy: 'machine_end_beep' });
    expect(left.text).toContain('वापस कॉल करें');
    await webhook(`/calls/${second.id}/status`, { CallSid: second.sid, CallStatus: 'completed', CallDuration: '15' });
    // The message was left: ringing them again would be pestering.
    expect((await theCall(second.id)).status).toBe('VOICEMAIL');
    await setAgent({ voicemailMessage: null });
  });

  it('puts them through to the number the workspace set, and only that', async () => {
    await as(f.ownerToken).patch('/calling/agent').send({ transferNumber: '98765 00000' });
    const { id, sid } = await ring();
    await webhook(`/calls/${id}/answer`, { CallSid: sid, AnsweredBy: 'human' });
    brain.script = [{ say: 'जोड़ रही हूँ।', action: 'transfer', number: '+15550001111' }];
    const turn = await webhook(`/calls/${id}/turn`, { CallSid: sid, SpeechResult: 'किसी इंसान से बात कराओ' });
    expect(turn.text).toContain(`<Dial callerId="${FROM}">+919876500000</Dial>`);
    brain.script = [{ outcome: 'CALLBACK' }];
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'completed', CallDuration: '30' });
  });

  it('never calls again somebody who asked not to be called', async () => {
    const number = '+919811111111';
    const { id, sid } = await ring({ number });
    await webhook(`/calls/${id}/answer`, { CallSid: sid, AnsweredBy: 'human' });
    brain.script = [{ say: 'माफ़ कीजिए।', action: 'end' }, { summary: 'Asked not to be called.', outcome: 'DO_NOT_CALL' }];
    await webhook(`/calls/${id}/turn`, { CallSid: sid, SpeechResult: 'दोबारा कॉल मत करना' });
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'completed', CallDuration: '10' });

    const refused = await as(f.ownerToken).post('/calling/calls').send({ phone: number, consent: true });
    expect(refused.status).toBe(422);
    phone.calls = [];
    const slipped = await ring({ number });
    expect(slipped.call).toMatchObject({ status: 'CANCELLED', endReason: 'do_not_call' });
    expect(phone.calls).toEqual([]);
  });

  it('says in plain words why a call could not be placed', async () => {
    phone.refuse = { code: 21219, message: 'unverified' };
    const { call } = await ring();
    expect(call.status).toBe('FAILED');
    expect(call.error).toMatch(/trial account/);
  });
});

describe('limits', () => {
  it('never rings two people for one call, or more lines than allowed', async () => {
    await setAgent({ maxConcurrent: 1 });
    const agent = await system(() => prisma.callingAgent.findUnique({ where: { tenantId: f.tenant.id } }));
    await system(() =>
      prisma.phoneCall.createMany({
        data: ['+919822222221', '+919822222222'].map((number) => ({ tenantId: f.tenant.id, callingAgentId: agent.id, phone: number })),
      }),
    );
    await Promise.all([1, 2, 3].map(() => dispatchCalls({ tenantId: f.tenant.id })));
    await vi.waitFor(() => expect(phone.calls.length).toBeGreaterThan(0));
    expect(phone.calls).toHaveLength(1);
    const live = await system(() => prisma.phoneCall.findFirst({ where: { providerCallId: phone.calls[0].sid } }));
    await webhook(`/calls/${live.id}/status`, { CallSid: live.providerCallId, CallStatus: 'canceled' });
    await system(() => prisma.phoneCall.updateMany({ where: { tenantId: f.tenant.id, status: { in: ['QUEUED', 'DIALING'] } }, data: { status: 'CANCELLED' } }));
    await setAgent({ maxConcurrent: 5 });
  });

  it('stops when the plan’s minutes are gone, unless the plan prices more', async () => {
    await system(() => setVersionLegacy(prisma, f.version.id, { monthlyCallMinutes: 1 }));
    // Written straight to the table, past the plan service that would forget cached limits (48.4).
    forgetEntitlements();
    const gone = await as(f.ownerToken).post('/calling/calls').send({ phone: '9833333333', consent: true });
    expect(gone.body.error.message).toMatch(/call minutes available/);
    await system(() => setVersionLegacy(prisma, f.version.id, { overagePerCallMinuteMinor: 400 }));
    forgetEntitlements();
    const priced = await as(f.adminToken).get('/admin/calling');
    const mine = priced.body.data.workspaces.find((row) => row.tenant.id === f.tenant.id);
    expect(mine.money.extraRevenueMinor).toBe((mine.money.minutesUsed - 1) * 400);
    // Staff see figures, never what was said.
    expect(JSON.stringify(priced.body)).not.toMatch(/transcript|Booked for Friday/);

    await as(f.adminToken).patch(`/admin/calling/tenants/${f.tenant.id}`).send({ monthlyMinuteCap: 1 });
    expect((await as(f.ownerToken).get('/calling/agent')).body.data.readiness.canCall).toBe(false);
    await as(f.adminToken).patch(`/admin/calling/tenants/${f.tenant.id}`).send({ monthlyMinuteCap: null });
  });

  it('only calls in calling hours', () => {
    const agent = { timezone: 'Asia/Kolkata', windowStart: 9, windowEnd: 21, days: [1, 2, 3, 4, 5] };
    expect(withinHours(agent, new Date('2026-12-21T06:00:00Z'))).toBe(true); // Monday 11:30
    expect(withinHours(agent, new Date('2026-12-21T17:00:00Z'))).toBe(false); // Monday 22:30
    expect(withinHours(agent, new Date('2026-12-20T06:00:00Z'))).toBe(false); // Sunday
    // Even a row that says otherwise cannot ring at 5 in the morning.
    expect(withinHours({ ...agent, windowStart: 0 }, new Date('2026-12-20T23:30:00Z'))).toBe(false);
  });

  it('dials abroad only where our staff allow it', async () => {
    const { call } = await ring({ number: '+14155550123' });
    expect(call).toMatchObject({ status: 'CANCELLED', endReason: 'country_not_allowed' });
  });
});

describe('campaigns', () => {
  it('takes a list, says who it left out and why, and needs consent to start', async () => {
    const made = await as(f.ownerToken).post('/calling/campaigns').send({ name: 'Goa leads', brief: 'Goa, 3 nights, ₹9,999.' });
    f.campaign = made.body.data.id;
    const added = await as(f.ownerToken)
      .post(`/calling/campaigns/${f.campaign}/contacts`)
      .send({
        contacts: [
          { phone: '98444 44441', name: 'Meera', context: { city: 'Pune' } },
          { phone: '9844444441' },
          { phone: 'call me' },
          { phone: '+919811111111' },
          { phone: '+14155550123' },
        ],
      });
    expect(added.body.data.added).toBe(1);
    expect(added.body.data.skipped.map((row) => row.reason)).toEqual([
      'Already on the list',
      'Not a phone number',
      'On the do-not-call list',
      'Calls to this country are not switched on',
    ]);
    // A new start time moves the people already on the list.
    const at = new Date(Date.now() + 86_400_000);
    const moved = await as(f.ownerToken).patch(`/calling/campaigns/${f.campaign}`).send({ startAt: at.toISOString() });
    expect(moved.body.data.total).toBe(1);
    const queued = () => system(() => prisma.phoneCall.findFirst({ where: { campaignId: f.campaign } }));
    expect((await queued()).scheduledAt).toEqual(at);
    await as(f.ownerToken).patch(`/calling/campaigns/${f.campaign}`).send({ startAt: null });
    expect((await queued()).scheduledAt.getTime()).toBeLessThanOrEqual(Date.now());
    // Adding people rings nobody: the campaign has not started.
    expect(phone.calls).toEqual([]);

    expect((await as(f.ownerToken).post(`/calling/campaigns/${f.campaign}/status`).send({ status: 'RUNNING' })).status).toBe(422);
    const started = await as(f.ownerToken).post(`/calling/campaigns/${f.campaign}/status`).send({ status: 'RUNNING', consent: true });
    expect(started.status).toBe(200);
    expect(started.body.data.consentById).toBe(f.owner.id);
    await vi.waitFor(() => expect(phone.calls).toHaveLength(1), { timeout: 5000 });
  });

  it('gives the agent the brief, finishes when everybody is done, and counts the result', async () => {
    const call = await vi.waitFor(async () => {
      const row = await system(() => prisma.phoneCall.findFirst({ where: { campaignId: f.campaign } }));
      expect(row.providerCallId).toBeTruthy();
      return row;
    });
    await webhook(`/calls/${call.id}/answer`, { CallSid: call.providerCallId, AnsweredBy: 'human' });
    brain.script = [{ say: 'ठीक है।', action: 'end' }, { outcome: 'INTERESTED', summary: 'Wants details.' }];
    await webhook(`/calls/${call.id}/turn`, { CallSid: call.providerCallId, SpeechResult: 'डिटेल भेजो' });
    expect(JSON.stringify(brain.seen[0])).toContain('₹9,999');
    await webhook(`/calls/${call.id}/status`, { CallSid: call.providerCallId, CallStatus: 'completed', CallDuration: '40' });

    const campaign = (await as(f.ownerToken).get(`/calling/campaigns/${f.campaign}`)).body.data;
    expect(campaign).toMatchObject({ status: 'COMPLETED', total: 1, done: 1, converted: 0 });

    // A person marks what really came of it, and that is what counts.
    const marked = await as(f.ownerToken).patch(`/calling/calls/${call.id}`).send({ converted: true, notes: 'Paid on WhatsApp' });
    expect(marked.body.data).toMatchObject({ outcome: 'CONVERTED', outcomeBy: 'HUMAN', converted: true });
    expect((await as(f.ownerToken).get(`/calling/campaigns/${f.campaign}`)).body.data.converted).toBe(1);
  });
});

describe('watching and stopping it', () => {
  it('shows the figures on one dashboard', async () => {
    const { data } = (await as(f.ownerToken).get('/calling/dashboard?days=7')).body;
    expect(data.totals.converted).toBeGreaterThanOrEqual(2);
    expect(data.outcomes.DO_NOT_CALL).toBe(1);
    expect(data.daily).toHaveLength(7);
    expect(data.daily.reduce((sum, day) => sum + day.calls, 0)).toBe(data.totals.calls);
    expect((await as(f.otherOwnerToken).get('/calling/dashboard')).body.data.agent).toBeNull();
  });

  it('hangs up when a teammate says so, and does not ring back', async () => {
    const { id, sid } = await ring();
    await as(f.ownerToken).post(`/calling/calls/${id}/cancel`).send({});
    expect(phone.hungUp).toEqual([sid]);
    await webhook(`/calls/${id}/status`, { CallSid: sid, CallStatus: 'completed', CallDuration: '3' });
    expect((await theCall(id)).status).toBe('NO_ANSWER');
  });

  it('answers when somebody phones it, by the number and the account', async () => {
    const sid = `CA${randomBytes(16).toString('hex')}`;
    const fields = { CallSid: sid, From: '+919855555555', To: FROM, AccountSid: SID };
    expect((await webhook('/incoming', { ...fields, AccountSid: `AC${'0'.repeat(32)}` })).status).toBe(403);
    const answered = await webhook('/incoming', fields);
    expect(answered.text).toContain('<Gather');
    expect((await webhook('/incoming/status', { CallSid: sid, CallStatus: 'completed', CallDuration: '12' })).status).toBe(204);
    const row = await system(() => prisma.phoneCall.findUnique({ where: { providerCallId: sid } }));
    expect(row).toMatchObject({ direction: 'INBOUND', status: 'COMPLETED', billedMinutes: 1 });
  });

  it('is stopped at once when our staff suspend it', async () => {
    const { sid } = await ring();
    await as(f.adminToken).patch(`/admin/calling/tenants/${f.tenant.id}`).send({ approval: 'SUSPENDED', approvalNote: 'Complaints' });
    expect(phone.hungUp).toContain(sid);
    phone.calls = [];
    await ring();
    expect(phone.calls).toEqual([]);
    expect((await as(f.ownerToken).post('/calling/approval').send({})).status).toBe(409);
  });
});

describe('small things that would be big', () => {
  it('reads phone numbers the way people write them, and guesses no country', () => {
    for (const written of ['98765 43210', '098765-43210', '+91 98765 43210', '919876543210', '0091 9876543210']) {
      expect(normalisePhone(written), written).toBe('+919876543210');
    }
    for (const wrong of ['12345', '4155550123', 'abc', '', '+0123456789']) expect(() => normalisePhone(wrong), wrong).toThrow();
  });

  it('keeps only answers to what was asked, under the name it was asked by', () => {
    const questions = [{ key: 'dates', label: 'Travel dates' }];
    const learned = { 'dates (Travel dates)': '10 January', priceInfo: 'provided', nested: { a: 1 } };
    expect(cleanCollected(learned, questions)).toEqual({ dates: '10 January' });
    expect(cleanCollected(learned)).toEqual({ 'dates (Travel dates)': '10 January', priceInfo: 'provided' });
  });

  it('reads the model’s JSON through fences and chatter, and never speaks braces', () => {
    expect(readJson('Sure!\n```json\n{"say":"hi","action":"end"}\n```')).toEqual({ say: 'hi', action: 'end' });
    expect(readJson('hello')).toBeNull();
    expect(readJson('{broken')).toBeNull();
  });

  it('has every fixed line, a voice of each gender and a speech code for every language', () => {
    for (const [id, spec] of Object.entries(CALL_LANGUAGES)) {
      const lines = spec.like ? CALL_LANGUAGES[spec.like] : spec;
      for (const key of ['disclosure', 'recording', 'reprompt', 'goodbye', 'transfer']) expect(lines[key], `${id} ${key}`).toBeTruthy();
      for (const part of ['{name}', '{agent}', '{company}']) expect(lines.disclosure, id).toContain(part);
      expect(new Set(spec.voices.map((voice) => voice.gender)), id).toEqual(new Set(['female', 'male']));
      expect(spec.speech, id).toBeTruthy();
    }
  });
});
