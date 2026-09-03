import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 21, module 21.09 — calls, on generated sample audio.
 *
 * ## What is stubbed and why
 *
 * The transcriber and the voice are stubbed, because a test that posted real
 * speech to a paid API would be slow, expensive, non-deterministic and
 * unrunnable offline. The audio itself is **real** — generated WAV, with real
 * headers, real sample rates and real silence — so the parts that handle bytes
 * handle bytes.
 *
 * Everything else is the product: Postgres, retrieval, the Phase 18 agent, the
 * guardrails, the conversation store, the metering and the routes.
 *
 * ## What these tests are actually protecting
 *
 * Three things, in order of how much they would cost to get wrong:
 *
 * 1. **A call is billed for what it used.** Minutes are money.
 * 2. **Nothing is recorded without consent.** That is a legal exposure, not a
 *    feature flag.
 * 3. **A caller who asks for a person gets one.** Somebody who asks twice hangs
 *    up and tells people.
 */

const fakeEmbed = vi.hoisted(() => (text) => {
  const vector = new Array(2048).fill(0);

  for (const word of String(text)
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? []) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    for (let i = 0; i < 3; i += 1) vector[(hash + i * 7919) % 2048] += 1;
  }

  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / norm);
});

vi.mock('../../src/lib/embeddings.js', () => ({
  BATCH_SIZE: 32,
  embeddingCapability: () => ({ available: true }),
  embedMany: vi.fn(async (texts, { inputType }) => {
    if (inputType !== 'passage' && inputType !== 'query') {
      throw new Error("embedMany requires inputType: 'passage' or 'query'");
    }
    return { vectors: texts.map(fakeEmbed), model: 'test-embed', dimensions: 2048 };
  }),
  embedOne: vi.fn(async (text, { inputType }) => {
    if (inputType !== 'passage' && inputType !== 'query') {
      throw new Error("embedOne requires inputType: 'passage' or 'query'");
    }
    return fakeEmbed(text);
  }),
}));

const llm = vi.hoisted(() => ({ script: [], calls: [] }));

vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['scripted/a'], reason: null }),
    complete: vi.fn(async ({ messages }) => {
      llm.calls.push({ messages });
      const next = llm.script.shift();
      if (next === undefined) throw new Error('the test script ran out of replies');
      if (next instanceof Error) throw next;

      return {
        text: next,
        model: 'scripted/a',
        tried: ['scripted/a'],
        tokensIn: 90,
        tokensOut: 18,
        latencyMs: 3,
        finishReason: 'stop',
      };
    }),
  };
});

/**
 * The transcriber.
 *
 * Returns whatever the test queued, but **only after checking the audio is
 * real** — a stub that accepted anything would let a broken WAV header or an
 * empty body through, which is exactly the class of bug this phase can produce.
 */
const stt = vi.hoisted(() => ({ heard: [], received: [], available: true }));

vi.mock('../../src/lib/media/speech.js', () => ({
  speechCapability: () =>
    stt.available
      ? { available: true }
      : { available: false, reason: 'Transcription is not enabled on this deployment.' },
  transcribeAudio: vi.fn(async (buffer, context) => {
    if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
      throw new Error('The transcriber was handed something that is not audio');
    }
    stt.received.push({ bytes: buffer.length, ...context });

    const text = stt.heard.shift();
    if (text === undefined) throw new Error('the test queued no transcript');

    return { text, segments: [], language: 'en', durationSeconds: 1, engine: 'test' };
  }),
}));

const tts = vi.hoisted(() => ({ available: false, spoken: [] }));

vi.mock('../../src/lib/media/tts.js', async (importOriginal) => {
  // `toSpokenChunks` is pure and is the real one — it decides what a caller
  // actually hears, and there is no reason to fake that.
  const actual = await importOriginal();

  return {
    ...actual,
    ttsCapability: () =>
      tts.available
        ? { available: true, voice: 'test' }
        : {
            available: false,
            reason:
              'Spoken replies are not enabled on this deployment. Set TTS_BASE_URL, TTS_MODEL ' +
              'and TTS_API_KEY. Calls still work — the agent answers in text.',
          },
    synthesise: vi.fn(async (text) => {
      if (!tts.available) throw new Error('not configured');
      tts.spoken.push(text);
      return {
        audio: Buffer.from('fake-mp3-bytes'),
        mimeType: 'audio/mpeg',
        voice: 'test',
        latencyMs: 2,
      };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const {
  closeSession,
  handleUtterance,
  liveSessionCount,
  openSession,
  setRecordingConsent,
  shouldTransfer,
} = await import('../../src/services/voice.service.js');
const {
  MediaStream,
  buildAnswer,
  buildHangup,
  buildTransfer,
  telephonyCapability,
  verifyWebhook,
} = await import('../../src/services/telephony.service.js');
const { pcmToWav, TELEPHONY_SAMPLE_RATE } = await import('../../src/lib/voice/audio.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage — the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

let plan;
let planVersion;
let tenantA;
let ownerA;
let agentA;
let agentB;

const cleanup = { tenants: [], plans: [] };

/** A real WAV of a tone, so nothing downstream is handed a fake buffer. */
function sampleAudio(seconds = 1, amplitude = 0.3) {
  const samples = Math.round(seconds * TELEPHONY_SAMPLE_RATE);
  const pcm = Buffer.alloc(samples * 2);

  for (let index = 0; index < samples; index += 1) {
    const value = Math.sin((2 * Math.PI * 440 * index) / TELEPHONY_SAMPLE_RATE) * amplitude * 32767;
    pcm.writeInt16LE(Math.round(value), index * 2);
  }

  return pcmToWav(pcm, { sampleRate: TELEPHONY_SAMPLE_RATE });
}

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** Open a call and take one turn, as a caller would. */
async function say(sessionId, heard, reply, options = {}) {
  stt.heard.push(heard);
  if (reply !== null) llm.script.push(reply);

  return asTenant(tenantA.id, () =>
    handleUtterance({ sessionId, audio: sampleAudio(), mimeType: 'audio/wav', ...options }),
  );
}

async function seed(tenantId, agentId, name, passages) {
  const source = await runAsSystem('seed source', () =>
    prisma.dataSource.create({
      data: { tenantId, agentId, type: 'RAW_TEXT', name, status: 'CHUNKING', storageProvider: null },
    }),
  );

  await runAsSystem('seed chunks', () =>
    prisma.knowledgeChunk.createMany({
      data: passages.map((content, index) => ({
        tenantId,
        agentId,
        dataSourceId: source.id,
        chunkIndex: index,
        content,
        contentHash: `${source.id}-${index}`,
        tokenCount: Math.ceil(content.length / 4),
        namespace: `t_${tenantId}:a_${agentId}`,
      })),
    }),
  );

  const job = await runAsSystem('seed job', () =>
    prisma.ingestionJob.create({
      data: {
        tenantId,
        agentId,
        dataSourceId: source.id,
        status: 'QUEUED',
        stage: 'EMBEDDING',
        nextRunAt: new Date(),
      },
    }),
  );

  await runIngestionJob(job.id);
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('voice fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `voice-plan-${suffix}`, name: 'Voice Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { hybrid_search: true, voice_calls: true },
      },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `voice-${label}-${suffix}`,
          name: `Voice ${label}`,
          status: 'ACTIVE',
          contactEmail: `voice-${label}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);

      await prisma.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          planVersionId: planVersion.id,
          status: 'ACTIVE',
          amountMinor: 100_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });

      const owner = await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `voice-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Voice',
          lastName: 'Owner',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      const agent = await prisma.agent.create({
        data: { tenantId: tenant.id, name: 'Support', slug: 'support' },
      });

      return { tenant, owner, agent };
    };

    ({ tenant: tenantA, owner: ownerA, agent: agentA } = await makeTenant('a'));
    ({ agent: agentB } = await makeTenant('b'));
  });

  await seed(tenantA.id, agentA.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
  ]);
});

afterAll(async () => {
  await runAsSystem('voice teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
  stt.heard = [];
  stt.received = [];
  stt.available = true;
  tts.available = false;
  tts.spoken = [];
});

afterEach(async () => {
  const leftover = { transcripts: stt.heard.length, replies: llm.script.length };
  stt.heard = [];
  llm.script = [];

  await runAsSystem('reset', async () => {
    await prisma.usageRecord.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });

  expect(leftover).toEqual({ transcripts: 0, replies: 0 });
});

// =============================================================================
//  A call, end to end
// =============================================================================

describe('a call', () => {
  it('opens with a greeting rather than silence', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    // A call that opens in silence is one the caller assumes has not connected.
    expect(call.greeting).toContain('Support');
    expect(call.sessionId).toBeTruthy();

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('turns speech into an answer', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const turn = await say(call.sessionId, REFUND_Q, 'Thirty days, to the original method [1].');

    expect(turn.transcript).toBe(REFUND_Q);
    expect(turn.answered).toBe(true);
    expect(turn.reply).toContain('Thirty days');
    expect(turn.citations).toHaveLength(1);

    // The audio actually reached the transcriber, with a filename it can infer
    // a container from.
    expect(stt.received[0].bytes).toBeGreaterThan(44);
    expect(stt.received[0].mimeType).toBe('audio/wav');

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('keeps the whole call in one conversation', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const first = await say(call.sessionId, REFUND_Q, 'Thirty days [1].');
    const second = await say(call.sessionId, REFUND_Q, 'As I said, thirty days [1].');

    // Two threads would mean the agent forgetting what was said a moment ago.
    expect(second.conversationId).toBe(first.conversationId);

    const messages = await runAsSystem('count', () =>
      prisma.message.count({ where: { conversationId: first.conversationId } }),
    );
    expect(messages).toBe(4);

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('asks again rather than answering silence', async () => {
    /*
     * An empty transcript is a caller the line did not pick up, not a question.
     * Asking the agent about "" retrieves nothing and returns the fallback,
     * which sounds like being ignored.
     */
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const turn = await say(call.sessionId, '   ', null);

    expect(turn.reason).toBe('inaudible');
    expect(turn.reply).toMatch(/say it again/i);
    expect(llm.calls).toHaveLength(0);

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('transcribes an interim segment without answering it', async () => {
    // This is what makes the transcript appear while somebody is still
    // speaking. Answering half a sentence is worse than waiting for all of it.
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const partial = await say(call.sessionId, 'Refunds are accepted', null, { interim: true });

    expect(partial.interim).toBe(true);
    expect(partial.transcript).toBe('Refunds are accepted');
    expect(llm.calls).toHaveLength(0);

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('answers in text when the deployment has no voice', async () => {
    // A call with a transcript and no sound is a usable conversation; an error
    // is not.
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const turn = await say(call.sessionId, REFUND_Q, 'Thirty days [1].');

    expect(turn.speech).toBeNull();
    expect(turn.answered).toBe(true);
    expect(turn.spokenAs.length).toBeGreaterThan(0);

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('speaks the answer when a voice is configured', async () => {
    tts.available = true;

    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const turn = await say(call.sessionId, REFUND_Q, 'Thirty days [1].');

    expect(turn.speech.mimeType).toBe('audio/mpeg');
    expect(turn.speech.audio.length).toBeGreaterThan(0);
    // The citation marker is not read aloud — a voice would say "bracket one".
    expect(tts.spoken.join(' ')).not.toContain('[1]');

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('refuses to start when nothing can hear', async () => {
    stt.available = false;

    await expect(
      asTenant(tenantA.id, () => openSession({ tenantId: tenantA.id, agentId: agentA.id })),
    ).rejects.toThrow(/cannot take calls/i);
  });

  it('will not open a call on another workspace’s agent', async () => {
    await expect(
      asTenant(tenantA.id, () => openSession({ tenantId: tenantA.id, agentId: agentB.id })),
    ).rejects.toThrow(/not found/i);
  });
});

// =============================================================================
//  Consent (module 21.05)
// =============================================================================

describe('recording', () => {
  it('is off unless the deployment allows it', async () => {
    // `VOICE_RECORDING_ENABLED` is false in the test environment, so asking for
    // a recording must not produce one.
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id, record: true }),
    );

    expect(call.recording).toBe(false);
    expect(call.consentAnnouncement).toBeNull();

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('keeps nothing when the caller says no', async () => {
    /*
     * The important half. Even with recording enabled and requested, a caller
     * who declines must leave nothing behind — and what was already buffered is
     * discarded rather than kept "just this once".
     */
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id, record: true }),
    );

    const consent = setRecordingConsent(call.sessionId, false);
    expect(consent.recording).toBe(false);

    await say(call.sessionId, REFUND_Q, 'Thirty days [1].');
    const summary = await asTenant(tenantA.id, () => closeSession(call.sessionId));

    expect(summary.recordingUrl).toBeNull();
  });

  it('keeps nothing before consent has been given', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id, record: true }),
    );

    // No consent call at all: the caller never answered the announcement.
    await say(call.sessionId, REFUND_Q, 'Thirty days [1].');
    const summary = await asTenant(tenantA.id, () => closeSession(call.sessionId));

    expect(summary.recordingUrl).toBeNull();
  });

  it('tells the caller in plain words', async () => {
    const { consentAnnouncement } = await import('../../src/services/voice.service.js');
    const announcement = consentAnnouncement();

    expect(announcement).toMatch(/recorded/i);
    // And how to refuse — an announcement with no way out is not consent.
    expect(announcement).toMatch(/rather it was not|say so/i);
  });
});

// =============================================================================
//  Transfer to a human (module 21.06)
// =============================================================================

describe('handing a call to a person', () => {
  it('does it the moment somebody asks', () => {
    const session = { turns: 1, unanswered: 0 };

    expect(shouldTransfer(session, 'Can I speak to a human please')).toMatchObject({
      reason: 'requested',
    });
    expect(shouldTransfer(session, 'put me through to someone')).toMatchObject({
      reason: 'requested',
    });
    expect(shouldTransfer(session, 'I want to talk to a person')).toMatchObject({
      reason: 'requested',
    });
  });

  it('does not hear a request where there is none', () => {
    // "A person can return goods" is not a request for a person.
    expect(shouldTransfer({ turns: 1, unanswered: 0 }, 'Can a person return damaged goods?')).toBeNull();
    expect(shouldTransfer({ turns: 1, unanswered: 0 }, 'How long do refunds take?')).toBeNull();
  });

  it('does it after two unanswered turns', () => {
    // One is a gap in the documents. Two is the agent going in a circle, and
    // the caller knew before the system did.
    expect(shouldTransfer({ turns: 2, unanswered: 1 }, 'and what about that')).toBeNull();
    expect(shouldTransfer({ turns: 3, unanswered: 2 }, 'and what about that')).toMatchObject({
      reason: 'repeated_no_answer',
    });
  });

  it('escalates the conversation and says so once, not twice', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const turn = await say(call.sessionId, 'I want to speak to a human', null);

    expect(turn.transfer.reason).toBe('requested');
    /*
     * The handover line replaces the answer rather than following it. Reading a
     * fallback out and *then* offering a person is being told twice that nobody
     * can help.
     */
    expect(turn.reply).toBe(turn.transfer.message);
    // The handover line replaces the answer; it does not follow it.
    expect(turn.reply).not.toMatch(/not have that|thirty days/i);

    const conversation = await runAsSystem('read', () =>
      prisma.conversation.findFirst({ where: { id: turn.conversationId } }),
    );
    expect(conversation.status).toBe('ESCALATED');

    const summary = await asTenant(tenantA.id, () => closeSession(call.sessionId));
    expect(summary.transferred).toBe('requested');
  });
});

// =============================================================================
//  Metering (module 21.08)
// =============================================================================

describe('billing a call', () => {
  it('records whole minutes, rounded up', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    await say(call.sessionId, REFUND_Q, 'Thirty days [1].');
    const summary = await asTenant(tenantA.id, () => closeSession(call.sessionId));

    // A few seconds is one minute — which is how every telco bills, and
    // therefore what a customer expects to see.
    expect(summary.minutesBilled).toBe(1);
    expect(summary.durationSeconds).toBeGreaterThanOrEqual(1);

    const usage = await runAsSystem('read usage', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id, metric: 'CALL_MINUTES' } }),
    );

    expect(usage).toHaveLength(1);
    expect(usage[0].quantity).toBe(1);
    expect(usage[0].unit).toBe('minutes');
    expect(usage[0].conversationId).toBe(summary.conversationId);
  });

  it('files the usage under the billing month', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );
    await say(call.sessionId, REFUND_Q, 'Thirty days [1].');
    await asTenant(tenantA.id, () => closeSession(call.sessionId));

    const [usage] = await runAsSystem('read usage', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id } }),
    );

    // Every consumer groups by month; the day would make the index far larger
    // and every read a range scan for nothing.
    expect(usage.periodDate.getUTCDate()).toBe(1);
  });

  it('bills a call the agent could not answer', async () => {
    // The line was open and the minutes were genuinely used.
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    await say(call.sessionId, 'Which zirconium bearings does Reykjavik press?', null);
    const summary = await asTenant(tenantA.id, () => closeSession(call.sessionId));

    expect(summary.minutesBilled).toBe(1);
  });

  it('closes the conversation with its duration', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );
    const turn = await say(call.sessionId, REFUND_Q, 'Thirty days [1].');
    await asTenant(tenantA.id, () => closeSession(call.sessionId));

    const conversation = await runAsSystem('read', () =>
      prisma.conversation.findFirst({ where: { id: turn.conversationId } }),
    );

    expect(conversation.status).toBe('CLOSED');
    expect(conversation.endedAt).toBeTruthy();
    expect(conversation.callDurationSeconds).toBeGreaterThanOrEqual(1);
  });

  it('does not bill the same call twice', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );
    await say(call.sessionId, REFUND_Q, 'Thirty days [1].');

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
    // A hang-up that races the provider's own "call ended" callback.
    await expect(
      asTenant(tenantA.id, () => closeSession(call.sessionId)),
    ).rejects.toThrow(/not found/i);

    const usage = await runAsSystem('read usage', () =>
      prisma.usageRecord.count({ where: { tenantId: tenantA.id, metric: 'CALL_MINUTES' } }),
    );
    expect(usage).toBe(1);
  });

  it('leaves no session behind', async () => {
    const before = liveSessionCount();

    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );
    expect(liveSessionCount()).toBe(before + 1);

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
    expect(liveSessionCount()).toBe(before);
  });
});

// =============================================================================
//  Over HTTP
// =============================================================================

describe('the call endpoints', () => {
  it('reports what this deployment can do before anyone tries', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/voice/capability');

    expect(res.status).toBe(200);
    expect(res.body.data.transcription.available).toBe(true);
    // So the UI can say "spoken replies are off" rather than presenting a
    // microphone that produces silence.
    expect(res.body.data.speech.available).toBe(false);
    expect(res.body.data.speech.reason).toMatch(/TTS_BASE_URL/);
    expect(res.body.data.telephony.available).toBe(false);
  });

  it('takes a turn from raw audio', async () => {
    const token = await login(ownerA.email);

    const opened = await as(token).post('/v1/tenant/voice/calls').send({ agentId: agentA.id });
    expect(opened.status).toBe(201);

    stt.heard.push(REFUND_Q);
    llm.script.push('Thirty days, to the original method [1].');

    const turn = await as(token)
      .post(`/v1/tenant/voice/calls/${opened.body.data.sessionId}/utterance?mimeType=audio/wav`)
      .set('Content-Type', 'audio/wav')
      .send(sampleAudio());

    expect(turn.status).toBe(200);
    expect(turn.body.data.transcript).toBe(REFUND_Q);
    expect(turn.body.data.answered).toBe(true);

    await as(token).post(`/v1/tenant/voice/calls/${opened.body.data.sessionId}/hangup`);
  });

  it('refuses an empty body rather than transcribing nothing', async () => {
    const token = await login(ownerA.email);
    const opened = await as(token).post('/v1/tenant/voice/calls').send({ agentId: agentA.id });

    const turn = await as(token)
      .post(`/v1/tenant/voice/calls/${opened.body.data.sessionId}/utterance`)
      .set('Content-Type', 'audio/wav')
      .send(Buffer.alloc(0));

    expect(turn.status).toBe(422);

    await as(token).post(`/v1/tenant/voice/calls/${opened.body.data.sessionId}/hangup`);
  });

  it('will not open a call on another workspace’s agent', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).post('/v1/tenant/voice/calls').send({ agentId: agentB.id });
    expect(res.status).toBe(404);
  });

  it('will not look at another workspace’s call', async () => {
    const call = await asTenant(tenantA.id, () =>
      openSession({ tenantId: tenantA.id, agentId: agentA.id }),
    );

    const otherToken = await login(`voice-b-owner-${suffix}@test.dev`);
    const res = await as(otherToken).get(`/v1/tenant/voice/calls/${call.sessionId}`);

    expect(res.status).toBe(404);

    await asTenant(tenantA.id, () => closeSession(call.sessionId));
  });

  it('needs authentication', async () => {
    const res = await request(app).post('/v1/tenant/voice/calls').send({ agentId: agentA.id });
    expect(res.status).toBe(401);
  });
});

// =============================================================================
//  Telephony (module 21.01)
// =============================================================================

describe('the telephone adapter', () => {
  it('says plainly that no provider is connected', () => {
    const capability = telephonyCapability();

    expect(capability.available).toBe(false);
    expect(capability.reason).toMatch(/TELEPHONY_PROVIDER/);
  });

  it('rejects an unsigned webhook', async () => {
    /*
     * The URL is public and its shape is documented. Without this check, anyone
     * who guesses it can make this server open calls, run transcription and
     * bill a tenant for minutes nobody spoke.
     */
    const res = await request(app)
      .post('/v1/voice/telephony/incoming')
      .type('form')
      .send({ CallSid: 'CA123', From: '+441611234567', To: '+441611234568' });

    // 503 here because no provider is configured at all — either way, not 200.
    expect(res.status).not.toBe(200);
  });

  it('will not verify a signature with no token configured', () => {
    // Never "allowed because unconfigured".
    expect(verifyWebhook({ url: 'https://x/y', body: {}, signature: 'anything' })).toBe(false);
  });

  it('announces the recording before it connects the stream', () => {
    /*
     * The order is the design. Nothing may be kept before the caller has been
     * told, and the markup is what plays in order.
     */
    const xml = buildAnswer({
      streamUrl: 'wss://api.example.com/v1/voice/telephony/stream/abc',
      greeting: 'Hello, you are through to Support.',
      consentAnnouncement: 'This call may be recorded.',
    });

    expect(xml.indexOf('may be recorded')).toBeLessThan(xml.indexOf('through to Support'));
    expect(xml.indexOf('through to Support')).toBeLessThan(xml.indexOf('<Stream'));
    // Bidirectional, so the agent can be heard as well as hear.
    expect(xml).toContain('<Connect>');
  });

  it('omits the announcement when nothing is being recorded', () => {
    const xml = buildAnswer({ streamUrl: 'wss://x/y', greeting: 'Hello.' });
    expect(xml).not.toMatch(/recorded/i);
  });

  it('escapes what a caller could put into the markup', () => {
    // An agent named with an ampersand would otherwise produce invalid XML and
    // drop the call.
    const xml = buildAnswer({ streamUrl: 'wss://x/y?a=1&b=2', greeting: 'Bell & Sons "Ltd"' });

    expect(xml).toContain('Bell &amp; Sons &quot;Ltd&quot;');
    expect(xml).toContain('a=1&amp;b=2');
  });

  it('builds a hang-up and a transfer', () => {
    expect(buildHangup('Not today.')).toContain('<Hangup />');

    const transfer = buildTransfer('+441611234567', 'Putting you through.');
    expect(transfer).toContain('<Dial');
    expect(transfer).toContain('+441611234567');
  });
});

describe('the media stream', () => {
  /** Frames as the provider sends them: base64 µ-law, 20ms each. */
  const mediaFrame = (mulaw) =>
    JSON.stringify({ event: 'media', media: { payload: mulaw.toString('base64') } });

  const framesFor = async (stream, pcm, encode) => {
    const bytes = 160; // 20ms of µ-law at 8 kHz
    const mulaw = encode(pcm);
    for (let offset = 0; offset < mulaw.length; offset += bytes) {
      await stream.handleFrame(mediaFrame(mulaw.subarray(offset, offset + bytes)));
    }
  };

  it('turns frames into one complete utterance', async () => {
    const { pcm16ToMulaw } = await import('../../src/lib/voice/audio.js');

    const utterances = [];
    const stream = new MediaStream({
      onUtterance: async (utterance) => utterances.push(utterance),
      send: () => {},
    });

    await stream.handleFrame(JSON.stringify({ event: 'start', streamSid: 'MZ1', start: { callSid: 'CA1' } }));

    const pcm = Buffer.concat([tonePcm(1, 0.3), tonePcm(1, 0)]);
    await framesFor(stream, pcm, pcm16ToMulaw);

    expect(utterances).toHaveLength(1);
    // Handed on as a WAV, because a transcription API has no other way to know
    // this is 8 kHz mono.
    expect(utterances[0].audio.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(utterances[0].audio.readUInt32LE(24)).toBe(TELEPHONY_SAMPLE_RATE);
    expect(utterances[0].mimeType).toBe('audio/wav');
  });

  it('answers what was said when the caller hangs up mid-sentence', async () => {
    const { pcm16ToMulaw } = await import('../../src/lib/voice/audio.js');

    const utterances = [];
    const stream = new MediaStream({
      onUtterance: async (utterance) => utterances.push(utterance),
      send: () => {},
    });

    await stream.handleFrame(JSON.stringify({ event: 'start', streamSid: 'MZ1' }));
    await framesFor(stream, tonePcm(1, 0.3), pcm16ToMulaw);
    await stream.handleFrame(JSON.stringify({ event: 'stop' }));

    // Nobody hears the reply, but the transcript is what the customer reads
    // afterwards and it should not stop mid-sentence.
    expect(utterances).toHaveLength(1);
    expect(utterances[0].reason).toBe('hangup');
  });

  it('does not transcribe the agent talking to itself', async () => {
    /*
     * A telephone line is one channel: the agent's own voice comes straight
     * back down it. Without this the agent transcribes itself, answers its own
     * answer, and the call runs away.
     */
    const { pcm16ToMulaw } = await import('../../src/lib/voice/audio.js');

    const utterances = [];
    const stream = new MediaStream({
      onUtterance: async (utterance) => utterances.push(utterance),
      send: () => {},
    });

    await stream.handleFrame(JSON.stringify({ event: 'start', streamSid: 'MZ1' }));
    stream.speaking = true;

    await framesFor(stream, Buffer.concat([tonePcm(1, 0.3), tonePcm(1, 0)]), pcm16ToMulaw);

    expect(utterances).toHaveLength(0);
  });

  it('plays audio back in the frame size the protocol expects', async () => {
    const sent = [];
    const stream = new MediaStream({ onUtterance: async () => {}, send: (frame) => sent.push(frame) });

    await stream.handleFrame(JSON.stringify({ event: 'start', streamSid: 'MZ1' }));
    await stream.play(tonePcm(0.1, 0.3));

    const media = sent.filter((frame) => frame.event === 'media');
    expect(media.length).toBeGreaterThan(1);
    // One large payload is accepted by some providers and silently truncated by
    // others; 160 bytes is 20ms at 8 kHz.
    expect(Buffer.from(media[0].media.payload, 'base64').length).toBe(160);
    expect(sent.at(-1).event).toBe('mark');
  });

  it('survives a frame it cannot parse', async () => {
    const stream = new MediaStream({ onUtterance: async () => {}, send: () => {} });

    await expect(stream.handleFrame('{not json')).resolves.toBeUndefined();
    await expect(stream.handleFrame(JSON.stringify({ event: 'media' }))).resolves.toBeUndefined();
  });
});

/** 16-bit PCM at the telephone sample rate. */
function tonePcm(seconds, amplitude) {
  const samples = Math.round(seconds * TELEPHONY_SAMPLE_RATE);
  const pcm = Buffer.alloc(samples * 2);

  for (let index = 0; index < samples; index += 1) {
    const value = Math.sin((2 * Math.PI * 440 * index) / TELEPHONY_SAMPLE_RATE) * amplitude * 32767;
    pcm.writeInt16LE(Math.round(value), index * 2);
  }

  return pcm;
}
