import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { makeTextPng } from '../helpers/text-image.js';
import { versionData } from '../helpers/plan-version.js';

/*
 * The pipeline's last stage is EMBEDDING, so a document is not finished until
 * it has vectors. Provider credentials are blanked for the whole suite, so the
 * provider is replaced rather than removed — see tests/helpers/fake-embeddings.js.
 */
vi.mock('../../src/lib/embeddings.js', async () => {
  const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
  return fakeEmbeddingModule();
});

/**
 * Phase 15 — media through the whole pipeline.
 *
 * Speech and vision are stubbed (third parties behind an API key); the rest is
 * real. What is being tested is the pipeline's handling of media, which is
 * different from a document's in four ways worth checking:
 *
 * 1. A duration limit that has to bite **before** a provider is paid.
 * 2. Progress, because a stage that takes twenty minutes needs a number.
 * 3. A transcript that a customer can correct, because the machine's reading
 *    of speech is a guess and the errors become answers.
 * 4. Failures that name what to configure rather than "an error occurred".
 */

const stubs = vi.hoisted(() => ({
  transcript: null,
  visionConfigured: false,
  visionText: null,
  caption: null,
  ffmpeg: { available: false, reason: 'ffmpeg is not installed (stubbed for tests)' },
  duration: null,
}));

/*
 * The stub marks its error the way the real module does. A mock that omits
 * `expose` would pass while the wrapper silently replaced the message naming
 * STT_BASE_URL with a generic one about the file — which is the bug this
 * suite exists to catch.
 */
vi.mock('../../src/lib/media/speech.js', async () => {
  const { exposeMessage } = await import('../../src/parsers/parse-error.js');
  return {
    speechCapability: () => (stubs.transcript ? { available: true } : { available: false, reason: 'off' }),
    transcribeAudio: vi.fn(async () => {
      if (!stubs.transcript) {
        throw exposeMessage(
          new Error(
            'Transcription is not enabled on this deployment. Set STT_BASE_URL, STT_MODEL and STT_API_KEY.',
          ),
        );
      }
      return stubs.transcript;
    }),
  };
});

vi.mock('../../src/lib/media/vision.js', () => ({
  isVisionConfigured: () => stubs.visionConfigured,
  captionImage: vi.fn(async () => stubs.caption),
  readImageText: vi.fn(async () => stubs.visionText ?? ''),
}));

vi.mock('../../src/lib/media/ffmpeg.js', () => ({
  ffmpegCapability: vi.fn(async () => stubs.ffmpeg),
  resetFfmpegDetection: vi.fn(),
  probeDuration: vi.fn(async () => stubs.duration),
  extractAudio: vi.fn(async () => Buffer.from('extracted-audio')),
  extractKeyframes: vi.fn(async () => []),
}));

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
await import('../../src/services/embedding.service.js');
const { stopOcr } = await import('../../src/lib/media/ocr.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let plan;
let planVersion;
let tenant;
let owner;
let agent;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

/**
 * Bytes that start like a real MP4/M4A container ('ftyp' at offset 4), so the
 * upload's type check (security phase) passes; the decoder itself is mocked.
 */
const fakeMedia = (size) =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(size - 12, 1)]);

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
});

async function ingest(token, { filename, content, mimeType, run = true }) {
  const prepared = await as(token)
    .post('/v1/tenant/uploads')
    .send({ agentId: agent.id, filename, sizeBytes: content.length, mimeType });
  expect(prepared.status).toBe(201);

  const completed = await request(app)
    .post(`/v1/tenant/uploads/${prepared.body.data.dataSourceId}/content`)
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', mimeType)
    .send(content);
  expect(completed.status).toBe(201);

  const jobId = completed.body.data.jobId;
  const outcome = run ? await runIngestionJob(jobId) : null;

  return { dataSourceId: completed.body.data.dataSource.id, jobId, outcome };
}

const transcriptOf = (count) => ({
  text: 'A stubbed transcript.',
  segments: Array.from({ length: count }, (_, i) => ({
    start: i * 20,
    end: (i + 1) * 20,
    text: `Transcript sentence ${i}, about refunds, delivery and the returns window.`,
  })),
  language: 'en',
  durationSeconds: count * 20,
  engine: 'stub-stt',
});

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('media fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `med-plan-${suffix}`, name: 'Media Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        maxDataSources: 100,
        storageMbQuota: 50,
        // Small, so a test can exceed it without generating an hour of audio.
        maxMediaMinutes: 5,
        features: {},
      }), include: { limits: true },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `med-co-${suffix}`,
        name: 'Media Co',
        status: 'ACTIVE',
        contactEmail: `med-${suffix}@test.dev`,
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

    agent = await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Media Agent', slug: 'media-agent' },
    });

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `med-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Med',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await stopOcr();
  await runAsSystem('media teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(async () => {
  stubs.transcript = null;
  stubs.visionConfigured = false;
  stubs.visionText = null;
  stubs.caption = null;
  stubs.ffmpeg = { available: false, reason: 'ffmpeg is not installed (stubbed for tests)' };
  stubs.duration = null;

  await runAsSystem('reset between tests', async () => {
    await prisma.knowledgeChunk.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.ingestionJob.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.dataSource.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================

describe('an image through the pipeline', () => {
  it('becomes passages the agent can answer from', async () => {
    stubs.visionConfigured = true;
    stubs.visionText = 'Starter 999 per month\nGrowth 2999 per month\nEnterprise 9999 per month';

    const token = await login(owner.email);
    const { dataSourceId, outcome } = await ingest(token, {
      filename: 'pricing.png',
      mimeType: 'image/png',
      content: makeTextPng(['PRICING'], { scale: 4 }),
    });

    expect(outcome.outcome).toBe('succeeded');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );
    expect(source.status).toBe('INDEXED');
    expect(source.chunkCount).toBeGreaterThan(0);

    const chunks = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );
    expect(chunks[0].content).toContain('Enterprise 9999');
  });

  it('fails with something actionable when nothing can be read', async () => {
    // No vision model, and a blank image Tesseract will find nothing in.
    const token = await login(owner.email);
    const { dataSourceId, outcome } = await ingest(token, {
      filename: 'blank.png',
      mimeType: 'image/png',
      content: makeTextPng(['  '], { scale: 4 }),
    });

    expect(outcome.outcome).toBe('dead');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );
    expect(source.status).toBe('FAILED');
    expect(source.statusMessage).toMatch(/could not be read|describing images/i);
  });
});

describe('audio through the pipeline', () => {
  it('stores a timestamped transcript as passages', async () => {
    stubs.transcript = transcriptOf(20);

    const token = await login(owner.email);
    const { dataSourceId, outcome } = await ingest(token, {
      filename: 'standup.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(4096),
    });

    expect(outcome.outcome).toBe('succeeded');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );
    expect(source.durationSeconds).toBe(400);
    expect(source.metadata.parsed.title).toBe('standup');

    const chunks = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId }, orderBy: { chunkIndex: 'asc' } }),
    );

    expect(chunks.length).toBeGreaterThan(0);
    // The timestamp has to reach the passage text: it is what the model reads
    // when it composes a citation, and metadata never reaches it.
    expect(chunks[0].content).toMatch(/\[\d+:\d\d\]/);
  });

  it('names what to configure when transcription is not set up', async () => {
    const token = await login(owner.email);
    const { dataSourceId, outcome } = await ingest(token, {
      filename: 'meeting.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(1024),
    });

    expect(outcome.outcome).toBe('dead');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );
    // "An error occurred" sends an operator looking in the wrong place.
    expect(source.statusMessage).toMatch(/STT_BASE_URL/);
  });
});

describe('video without ffmpeg', () => {
  it('says what to install rather than failing generically', async () => {
    stubs.transcript = transcriptOf(5);

    const token = await login(owner.email);
    const { dataSourceId } = await ingest(token, {
      filename: 'demo.mp4',
      mimeType: 'video/mp4',
      content: fakeMedia(2048),
    });

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );
    expect(source.status).toBe('FAILED');
    expect(source.statusMessage).toMatch(/ffmpeg/i);
  });
});

describe('the per-plan duration limit', () => {
  it('refuses a recording longer than the plan allows', async () => {
    stubs.transcript = transcriptOf(5);
    stubs.ffmpeg = { available: true, path: 'ffmpeg' };
    // Twelve minutes against a five-minute plan.
    stubs.duration = 12 * 60;

    const token = await login(owner.email);
    const { dataSourceId, outcome } = await ingest(token, {
      filename: 'long-webinar.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(4096),
    });

    expect(outcome.outcome).toBe('dead');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );
    // The message names both numbers, so the customer knows what to do.
    expect(source.statusMessage).toMatch(/12 minutes/);
    expect(source.statusMessage).toMatch(/5 minutes/);
  });

  it('lets a recording inside the limit through', async () => {
    stubs.transcript = transcriptOf(5);
    stubs.ffmpeg = { available: true, path: 'ffmpeg' };
    stubs.duration = 3 * 60;

    const token = await login(owner.email);
    const { outcome } = await ingest(token, {
      filename: 'short.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(4096),
    });

    expect(outcome.outcome).toBe('succeeded');
  });

  it('does not refuse a file whose duration cannot be read', async () => {
    stubs.transcript = transcriptOf(5);
    stubs.ffmpeg = { available: true, path: 'ffmpeg' };
    stubs.duration = null;

    // The size limit has already applied. Rejecting working audio because
    // ffprobe was unhappy is a reason the customer cannot act on.
    const token = await login(owner.email);
    const { outcome } = await ingest(token, {
      filename: 'unknown-length.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(4096),
    });

    expect(outcome.outcome).toBe('succeeded');
  });
});

describe('progress', () => {
  it('is recorded on the job and reaches the queue endpoint', async () => {
    stubs.transcript = transcriptOf(10);

    const token = await login(owner.email);
    const { jobId } = await ingest(token, {
      filename: 'progress.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(4096),
    });

    const job = await runAsSystem('read job', () => prisma.ingestionJob.findUnique({ where: { id: jobId } }));
    expect(job.progress).toBe(100);

    const listed = await as(token).get('/v1/tenant/ingestion-jobs');
    // A twenty-minute stage with only a spinner is indistinguishable from a
    // stuck one, from the customer's side and from ours.
    expect(listed.body.data[0]).toHaveProperty('progress');
    expect(listed.body.data[0]).toHaveProperty('progressNote');
  });
});

describe('correcting a transcript', () => {
  const setup = async () => {
    stubs.transcript = transcriptOf(10);
    const token = await login(owner.email);
    const { dataSourceId } = await ingest(token, {
      filename: 'interview.mp3',
      mimeType: 'audio/mpeg',
      content: fakeMedia(4096),
    });
    return { token, dataSourceId };
  };

  it('replaces the passages with the corrected text', async () => {
    const { token, dataSourceId } = await setup();

    const before = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    const res = await as(token)
      .patch(`/v1/tenant/data-sources/${dataSourceId}/transcript`)
      .send({ text: 'Our BLOOM filter rejects duplicates.\n\nThe returns window is thirty days.' });

    expect(res.status).toBe(200);

    const after = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    /*
     * The agent answers from these. A speech model turning "BLOOM filter" into
     * "bloom filter" becomes an answer the customer never traces back to an
     * upload three weeks earlier.
     */
    expect(after.map((c) => c.content).join(' ')).toContain('BLOOM filter');
    expect(after.map((c) => c.content).join(' ')).not.toContain('Transcript sentence');
    expect(after).not.toHaveLength(before.length + after.length);
  });

  it('records that it is no longer purely machine output', async () => {
    const { token, dataSourceId } = await setup();

    await as(token)
      .patch(`/v1/tenant/data-sources/${dataSourceId}/transcript`)
      .send({ text: 'A corrected transcript of the interview.' });

    const content = await as(token).get(`/v1/tenant/data-sources/${dataSourceId}/content`);

    // The review screen stops telling the customer to check what they just
    // corrected.
    expect(content.body.data.parsed.meta.generated).toBe('transcript-edited');
    expect(content.body.data.parsed.meta.editedAt).toBeTruthy();
  });

  it('refuses to empty a transcript', async () => {
    const { token, dataSourceId } = await setup();

    // Emptying is a delete, and there is a button for that.
    const res = await as(token)
      .patch(`/v1/tenant/data-sources/${dataSourceId}/transcript`)
      .send({ text: '   ' });

    expect(res.status).toBe(422);
  });

  it('refuses to edit a document, which says what it says', async () => {
    const token = await login(owner.email);
    const { dataSourceId } = await ingest(token, {
      filename: 'notes.txt',
      mimeType: 'text/plain',
      content: Buffer.from('# Notes\n\nA plain text document with real content in it.\n'),
    });

    const res = await as(token)
      .patch(`/v1/tenant/data-sources/${dataSourceId}/transcript`)
      .send({ text: 'Rewriting what the file actually contains.' });

    expect(res.status).toBe(409);
  });

  it('cannot be pointed at another workspace’s file', async () => {
    const { token } = await setup();

    const res = await as(token)
      .patch('/v1/tenant/data-sources/00000000-0000-4000-8000-000000000000/transcript')
      .send({ text: 'Not mine to edit.' });

    expect(res.status).toBe(404);
  });
});
