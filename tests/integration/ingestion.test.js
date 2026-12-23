import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { classifyUpload } from '../../src/config/upload-types.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { storage } from '../../src/lib/storage.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { EICAR_TEST_STRING, scanBuffer } from '../../src/lib/virus-scan.js';
import { runIngestionJob, runIngestionSweep } from '../../src/services/ingestion.service.js';
import { storageUsage } from '../../src/services/upload.service.js';
// Registers PARSING and CHUNKING. Imported explicitly so this file tests the
// pipeline the application actually runs, rather than whichever stages another
// test file happened to load into the worker first.
import '../../src/services/parsing.service.js';
import '../../src/services/embedding.service.js';
import { makePdf } from '../helpers/fixtures.js';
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
 * Phase 13, module 13.10 — upload → queued → processed.
 *
 * The pipeline is exercised end to end through HTTP, because the thing being
 * tested is the *sequence*: a signature that reserves a row, a transfer, a
 * confirmation that reads the real size back, and a job that moves the file
 * through its stages. Any one of those tested alone would pass while the chain
 * was broken.
 *
 * The parts worth the most attention are the ones that are silent when wrong:
 * a quota enforced against the size the client claimed rather than the size
 * that arrived, a job two workers both believe they own, and an infected file
 * that is retried three times instead of rejected once.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let plan;
let planVersion;
let tenant;
let owner;
let agent;
let otherTenant;
let otherOwner;
let otherAgent;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

/** The whole client-side dance, as the browser does it. */
async function upload(token, { agentId, filename, content, mimeType = 'application/pdf' }) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);

  const prepared = await as(token)
    .post('/v1/tenant/uploads')
    .send({ agentId, filename, sizeBytes: buffer.length, mimeType });

  if (prepared.status !== 201) return { prepared, completed: null };

  const completed = await request(app)
    .post(`/v1/tenant/uploads/${prepared.body.data.dataSourceId}/content`)
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', mimeType)
    .send(buffer);

  return { prepared, completed };
}

/**
 * A real PDF, not a few bytes that begin `%PDF`.
 *
 * These fixtures used to be `%PDF-1.4\n…\n%%EOF`, which was enough while the
 * pipeline stopped after scanning. Phase 14 registered a parser, so the same
 * files now reach something that genuinely reads them — and a hand-written
 * approximation fails there, correctly. Built once and reused; generating a
 * PDF per test is slower than the assertions it supports.
 */
let cachedPdf = null;
const pdfBytes = () => cachedPdf;

beforeAll(async () => {
  cachedPdf = await makePdf([
    { heading: 'Refund Policy', lines: ['Customers may return items within 30 days of delivery.'] },
  ]);

  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('ingestion fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `ing-plan-${suffix}`, name: 'Ingestion Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        maxDataSources: 100,
        // 1MB, so the quota can actually be reached in a test without writing
        // a gigabyte to somebody's disk.
        storageMbQuota: 1,
        features: {},
      }), include: { limits: true },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `ing-co-${suffix}`,
        name: 'Ingestion Co',
        status: 'ACTIVE',
        contactEmail: `ing-${suffix}@test.dev`,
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
      data: { tenantId: tenant.id, name: 'Ingest Agent', slug: 'ingest-agent' },
    });

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `ing-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Ing',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });

    otherTenant = await prisma.tenant.create({
      data: {
        slug: `ing-other-${suffix}`,
        name: 'Other Ingestion Co',
        status: 'ACTIVE',
        contactEmail: `ing-other-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(otherTenant.id);

    await prisma.subscription.create({
      data: {
        tenantId: otherTenant.id,
        planId: plan.id,
        planVersionId: planVersion.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });

    otherAgent = await prisma.agent.create({
      data: { tenantId: otherTenant.id, name: 'Other Agent', slug: 'other-agent' },
    });

    otherOwner = await prisma.tenantUser.create({
      data: {
        tenantId: otherTenant.id,
        email: `ing-other-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Oth',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('ingestion teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

/** Each test starts from an empty knowledge base, so quota sums are its own. */
beforeEach(async () => {
  await runAsSystem('reset sources between tests', async () => {
    await prisma.ingestionJob.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.dataSource.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    // The inventory has no foreign key to its owners (48.2); a hard delete here leaves it.
    await prisma.storageObject.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================

describe('the happy path: upload, queue, process', () => {
  it('carries one file from signature to a finished job', async () => {
    const token = await login(owner.email);

    // --- step 1: ask for somewhere to put it --------------------------------
    const content = pdfBytes();
    const prepared = await as(token).post('/v1/tenant/uploads').send({
      agentId: agent.id,
      filename: 'refund-policy.pdf',
      sizeBytes: content.length,
      mimeType: 'application/pdf',
    });

    expect(prepared.status).toBe(201);
    expect(prepared.body.data.dataSourceId).toBeDefined();
    expect(prepared.body.data.type).toBe('PDF');

    // The row exists before the file does, so a browser that dies mid-upload
    // leaves a trace rather than nothing.
    const pending = await runAsSystem('read pending', () =>
      prisma.dataSource.findUnique({ where: { id: prepared.body.data.dataSourceId } }),
    );
    expect(pending.status).toBe('UPLOADED');
    // The claimed size is not written to the field the quota is enforced on.
    expect(pending.sizeBytes).toBeNull();

    // --- step 2: the bytes ---------------------------------------------------
    const sent = await request(app)
      .post(`/v1/tenant/uploads/${pending.id}/content`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/pdf')
      .send(content);

    expect(sent.status).toBe(201);
    // Now the real size, from storage rather than from the client.
    expect(sent.body.data.dataSource.sizeBytes).toBe(content.length);
    expect(sent.body.data.jobId).toBeDefined();

    // --- step 3: the pipeline ------------------------------------------------
    const outcome = await runIngestionJob(sent.body.data.jobId);
    expect(outcome).toMatchObject({ claimed: true, outcome: 'succeeded' });

    const source = await runAsSystem('read processed', () =>
      prisma.dataSource.findUnique({ where: { id: pending.id } }),
    );

    /*
     * The pipeline walks as far as there are registered stages and then says
     * where it stopped. That boundary moved with every phase — SCANNING in 13,
     * PARSING and CHUNKING in 14, EMBEDDING in 17 — and has now reached the
     * end, so a finished document rests at INDEXED with nothing pending.
     *
     * A resting status with a message about something not being enabled is the
     * shape of an unfinished pipeline; here there is nothing left to name.
     */
    expect(source.status).toBe('INDEXED');
    expect(source.statusMessage).toBeNull();
    expect(source.metadata.scan).toMatchObject({ engine: 'builtin' });
    // And it really was read, not merely moved along.
    expect(source.chunkCount).toBeGreaterThan(0);

    const job = await runAsSystem('read job', () =>
      prisma.ingestionJob.findUnique({ where: { id: sent.body.data.jobId } }),
    );
    expect(job.status).toBe('SUCCEEDED');
    expect(job.finishedAt).not.toBeNull();
    expect(job.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('shows the job on the queue endpoint with everything the table renders', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'handbook.pdf',
      content: pdfBytes(),
    });

    const res = await as(token).get('/v1/tenant/ingestion-jobs');

    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ queued: 1, active: 1 });
    expect(res.body.data[0]).toMatchObject({
      status: 'QUEUED',
      attempt: 0,
      willRetry: false,
      dataSource: { name: 'handbook.pdf', type: 'PDF' },
    });
    expect(res.body.data[0].id).toBe(completed.body.data.jobId);
  });

  it('is idempotent when the client confirms twice', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'twice.pdf',
      content: pdfBytes(),
    });

    const again = await as(token).post(`/v1/tenant/uploads/${completed.body.data.dataSource.id}/complete`);

    expect(again.status).toBe(200);
    expect(again.body.data.alreadyComplete).toBe(true);

    // One job, not two. Two would produce duplicate chunks, which are invisible
    // until the agent quotes the same paragraph twice in one answer.
    const jobs = await as(token).get('/v1/tenant/ingestion-jobs');
    expect(jobs.body.data).toHaveLength(1);
  });
});

// =============================================================================

describe('file validation', () => {
  const token = () => login(owner.email);

  it('refuses a type nothing downstream can read, and says what it does accept', async () => {
    const res = await as(await token())
      .post('/v1/tenant/uploads')
      .send({ agentId: agent.id, filename: 'notes.xyz', sizeBytes: 100, mimeType: 'text/plain' });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/\.pdf/);
  });

  it('refuses a file with no extension rather than guessing', async () => {
    const res = await as(await token())
      .post('/v1/tenant/uploads')
      .send({ agentId: agent.id, filename: 'README', sizeBytes: 100 });

    expect(res.status).toBe(422);
  });

  it('names the actual limit when a file is too large', async () => {
    const res = await as(await token())
      .post('/v1/tenant/uploads')
      // 30MB text file: under the 50MB platform ceiling, over the 10MB the
      // catalog allows for text. The smaller of the two must win.
      .send({ agentId: agent.id, filename: 'huge.txt', sizeBytes: 30 * 1024 * 1024 });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/10MB/);
  });

  it('refuses an empty file', async () => {
    const res = await as(await token())
      .post('/v1/tenant/uploads')
      .send({ agentId: agent.id, filename: 'empty.pdf', sizeBytes: 0 });

    expect(res.status).toBe(422);
  });

  it('cannot be pointed at another workspace’s agent', async () => {
    const res = await as(await token())
      .post('/v1/tenant/uploads')
      .send({ agentId: otherAgent.id, filename: 'sneaky.pdf', sizeBytes: 100 });

    expect(res.status).toBe(404);
  });

  it('classifies on the extension, and reports a contradicting MIME type', () => {
    // Browsers get `.csv` and `.md` wrong routinely, so a mismatch is recorded
    // rather than fatal — but it must be *noticed*.
    expect(classifyUpload('data.csv', 'application/vnd.ms-excel')).toMatchObject({
      ok: true,
      mismatch: true,
    });
    expect(classifyUpload('data.csv', 'text/csv')).toMatchObject({ ok: true, mismatch: false });
    expect(classifyUpload('report.pdf', '')).toMatchObject({ ok: true, mismatch: false });
  });
});

// =============================================================================

describe('storage quota', () => {
  it('refuses an upload that would not fit, against the size the client claims', async () => {
    const token = await login(owner.email);

    const res = await as(token)
      .post('/v1/tenant/uploads')
      // 2MB against a 1MB allowance. Also under every per-type limit, so the
      // rejection can only be the quota.
      .send({ agentId: agent.id, filename: 'big.pdf', sizeBytes: 2 * 1024 * 1024 });

    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
  });

  it('enforces the real size at confirmation, not the claimed one', async () => {
    const token = await login(owner.email);

    // Claim 1KB, send 1.5MB. The signature was granted on the claim; the
    // allowance must be applied to what actually arrived.
    const prepared = await as(token)
      .post('/v1/tenant/uploads')
      .send({ agentId: agent.id, filename: 'liar.pdf', sizeBytes: 1024, mimeType: 'application/pdf' });
    expect(prepared.status).toBe(201);

    const oversized = Buffer.concat([pdfBytes(), Buffer.alloc(1_500_000, 0x20)]);
    const sent = await request(app)
      .post(`/v1/tenant/uploads/${prepared.body.data.dataSourceId}/content`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/pdf')
      .send(oversized);

    expect(sent.status).toBe(402);

    // And the file is not left sitting in the account. An orphaned blob nobody
    // has a live row for is a bill nobody can explain.
    const row = await runAsSystem('read discarded', () =>
      prisma.dataSource.findUnique({ where: { id: prepared.body.data.dataSourceId } }),
    );
    expect(row.deletedAt).not.toBeNull();
    expect(row.statusMessage).toMatch(/not kept/i);

    // The discarded file must not count against the allowance either.
    const usage = await storageUsage(tenant.id);
    expect(usage.usedBytes).toBe(0);
  });

  it('frees the allowance when a document is removed', async () => {
    const token = await login(owner.email);
    const content = pdfBytes();
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'temporary.pdf',
      content,
    });

    const before = await storageUsage(tenant.id);
    expect(before.usedBytes).toBe(content.length);

    const removed = await as(token).delete(`/v1/tenant/data-sources/${completed.body.data.dataSource.id}`);
    expect(removed.status).toBe(204);

    const after = await storageUsage(tenant.id);
    expect(after.usedBytes).toBe(0);
  });

  it('cancels the queued job when its document is removed', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'cancelled.pdf',
      content: pdfBytes(),
    });

    await as(token).delete(`/v1/tenant/data-sources/${completed.body.data.dataSource.id}`);

    const job = await runAsSystem('read cancelled job', () =>
      prisma.ingestionJob.findUnique({ where: { id: completed.body.data.jobId } }),
    );
    // Otherwise a worker claims a job for a file that no longer exists and
    // records a failure nobody caused.
    expect(job.status).toBe('CANCELLED');
  });

  it('reports usage the dashboard can draw a bar from', async () => {
    const usage = await storageUsage(tenant.id);

    expect(usage).toMatchObject({ limitMb: 1, unlimited: false });
    expect(usage.percentUsed).toBeGreaterThanOrEqual(0);
    expect(usage.remainingBytes).toBeGreaterThan(0);
  });
});

// =============================================================================

describe('malware scanning', () => {
  it('passes a genuine document', async () => {
    const verdict = await scanBuffer(pdfBytes(), {
      filename: 'ok.pdf',
      mimeType: 'application/pdf',
    });
    expect(verdict).toMatchObject({ clean: true, engine: 'builtin' });
  });

  it('catches the EICAR test file', async () => {
    const verdict = await scanBuffer(Buffer.from(EICAR_TEST_STRING), { filename: 'test.txt' });
    expect(verdict.clean).toBe(false);
    expect(verdict.signature).toBe('Eicar-Test-Signature');
  });

  it('catches a Windows executable wearing a .pdf extension', async () => {
    const verdict = await scanBuffer(Buffer.from([0x4d, 0x5a, 0x90, 0x00]), { filename: 'invoice.pdf' });
    expect(verdict.clean).toBe(false);
    expect(verdict.signature).toBe('Executable.Detected');
  });

  it('catches a legacy binary Office file renamed to .docx', async () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const verdict = await scanBuffer(ole, { filename: 'contract.docx' });
    expect(verdict.clean).toBe(false);
    expect(verdict.signature).toBe('Office.LegacyBinary');
  });

  it('catches a file sent as a PDF that does not begin like one', async () => {
    const verdict = await scanBuffer(Buffer.from('just some text'), {
      filename: 'notes.pdf',
      mimeType: 'application/pdf',
    });
    expect(verdict.clean).toBe(false);
    expect(verdict.signature).toBe('Mismatch.Pdf');
  });

  it('kills the job on an infected file instead of retrying it three times', async () => {
    const token = await login(owner.email);

    // Uploaded as .txt so validation lets it through — the scanner is what
    // must catch it, which is exactly the boundary being tested.
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'payload.txt',
      content: Buffer.from(EICAR_TEST_STRING),
      mimeType: 'text/plain',
    });
    expect(completed.status).toBe(201);

    const outcome = await runIngestionJob(completed.body.data.jobId);
    expect(outcome.outcome).toBe('dead');

    const job = await runAsSystem('read dead job', () =>
      prisma.ingestionJob.findUnique({ where: { id: completed.body.data.jobId } }),
    );
    // One attempt, not three. An infected file will still be infected later.
    expect(job.status).toBe('DEAD');
    expect(job.attempt).toBe(1);
    expect(job.nextRunAt).toBeNull();

    const source = await runAsSystem('read failed source', () =>
      prisma.dataSource.findUnique({ where: { id: completed.body.data.dataSource.id } }),
    );
    expect(source.status).toBe('FAILED');
    expect(source.statusMessage).toMatch(/EICAR/i);
  });

  it('tells the customer, in-app, when nobody is coming back to it', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'bad.txt',
      content: Buffer.from(EICAR_TEST_STRING),
      mimeType: 'text/plain',
    });

    await runIngestionJob(completed.body.data.jobId);

    const events = await runAsSystem('read events', () =>
      prisma.notificationEvent.findMany({ where: { tenantId: tenant.id } }),
    );
    expect(events.map((e) => e.type)).toContain('agent.training_failed');

    // And it reached a person, not just the event log — the type lives on the
    // event, so the notification is found through it.
    const inApp = await runAsSystem('read notifications', () =>
      prisma.notification.findMany({
        where: { tenantId: tenant.id, event: { type: 'agent.training_failed' } },
      }),
    );
    expect(inApp.length).toBeGreaterThan(0);
    expect(inApp[0].tenantUserId).toBe(owner.id);
    expect(inApp[0].level).toBe('CRITICAL');
  });
});

// =============================================================================

describe('the queue itself', () => {
  it('lets only one worker claim a job', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'contended.pdf',
      content: pdfBytes(),
    });

    const jobId = completed.body.data.jobId;
    const [first, second, third] = await Promise.all([
      runIngestionJob(jobId),
      runIngestionJob(jobId),
      runIngestionJob(jobId),
    ]);

    // Exactly one wins. Two would scan and index the same file twice.
    const claims = [first, second, third].filter((result) => result.claimed);
    expect(claims).toHaveLength(1);
  });

  it('picks up work nobody dispatched', async () => {
    const token = await login(owner.email);
    await upload(token, {
      agentId: agent.id,
      filename: 'swept.pdf',
      content: pdfBytes(),
    });

    // This is the whole queue when there is no Redis, and the safety net when
    // there is — a job whose dispatch failed is otherwise never run.
    const result = await runIngestionSweep({ limit: 10 });

    expect(result.examined).toBeGreaterThanOrEqual(1);
    expect(result.succeeded).toBeGreaterThanOrEqual(1);

    const jobs = await as(token).get('/v1/tenant/ingestion-jobs');
    expect(jobs.body.data[0].status).toBe('SUCCEEDED');
  });

  it('does not claim a job that is already finished', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'once.pdf',
      content: pdfBytes(),
    });

    await runIngestionJob(completed.body.data.jobId);
    const second = await runIngestionJob(completed.body.data.jobId);

    expect(second.claimed).toBe(false);
  });

  it('re-queues a dead job when the customer asks, with the attempts reset', async () => {
    const token = await login(owner.email);
    const { completed } = await upload(token, {
      agentId: agent.id,
      filename: 'retryable.txt',
      content: Buffer.from(EICAR_TEST_STRING),
      mimeType: 'text/plain',
    });

    await runIngestionJob(completed.body.data.jobId);

    const retried = await as(token).post(`/v1/tenant/ingestion-jobs/${completed.body.data.jobId}/retry`);

    expect(retried.status).toBe(200);
    expect(retried.body.data.status).toBe('QUEUED');
    // Reset, because somebody clicking "try again" is asserting that something
    // changed. Holding them to the burnt attempts makes the button do nothing.
    expect(retried.body.data.attempt).toBe(0);
  });
});

// =============================================================================

describe('one workspace cannot reach another’s files', () => {
  it('will not confirm an upload belonging to somebody else', async () => {
    const mine = await login(owner.email);
    const theirs = await login(otherOwner.email);

    const prepared = await as(mine)
      .post('/v1/tenant/uploads')
      .send({ agentId: agent.id, filename: 'private.pdf', sizeBytes: 40, mimeType: 'application/pdf' });

    const res = await as(theirs).post(`/v1/tenant/uploads/${prepared.body.data.dataSourceId}/complete`);
    expect(res.status).toBe(404);
  });

  it('will not delete somebody else’s document', async () => {
    const mine = await login(owner.email);
    const theirs = await login(otherOwner.email);

    const { completed } = await upload(mine, {
      agentId: agent.id,
      filename: 'mine.pdf',
      content: pdfBytes(),
    });

    const res = await as(theirs).delete(`/v1/tenant/data-sources/${completed.body.data.dataSource.id}`);
    expect(res.status).toBe(404);

    const still = await runAsSystem('verify', () =>
      prisma.dataSource.findUnique({ where: { id: completed.body.data.dataSource.id } }),
    );
    expect(still.deletedAt).toBeNull();
  });

  it('will not retry somebody else’s job', async () => {
    const mine = await login(owner.email);
    const theirs = await login(otherOwner.email);

    const { completed } = await upload(mine, {
      agentId: agent.id,
      filename: 'job.pdf',
      content: pdfBytes(),
    });

    const res = await as(theirs).post(`/v1/tenant/ingestion-jobs/${completed.body.data.jobId}/retry`);
    expect(res.status).toBe(404);
  });

  it('lists only its own documents and its own jobs', async () => {
    const mine = await login(owner.email);
    const theirs = await login(otherOwner.email);

    await upload(mine, { agentId: agent.id, filename: 'ours.pdf', content: pdfBytes() });
    await upload(theirs, { agentId: otherAgent.id, filename: 'theirs.pdf', content: pdfBytes() });

    const sources = await as(mine).get('/v1/tenant/data-sources');
    const jobs = await as(mine).get('/v1/tenant/ingestion-jobs');

    expect(sources.body.data.map((s) => s.name)).toEqual(['ours.pdf']);
    expect(jobs.body.data).toHaveLength(1);
  });
});

// =============================================================================

describe('the storage layer', () => {
  it('refuses a key that climbs out of the storage root', async () => {
    // Keys come from database rows, but a traversal here would be a read or a
    // write anywhere on the filesystem.
    await expect(storage().put('../../escaped.txt', Buffer.from('x'))).rejects.toThrow(
      /escapes the storage root/i,
    );
  });
});
