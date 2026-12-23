import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { runIngestionJob } from '../../src/services/ingestion.service.js';
import '../../src/services/parsing.service.js';
import '../../src/services/embedding.service.js';
import { makeDocx, makeNotReallyOoxml, makePdf, makeXlsx } from '../helpers/fixtures.js';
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
 * Phase 14 — a real file, uploaded, becoming passages in the database.
 *
 * The unit tests prove each parser reads its format. This proves the *pipeline*
 * carries the result all the way through: scan, parse, clean, chunk, store,
 * scoped to one workspace and one agent.
 *
 * The namespace assertion matters more than it looks. Phase 17 searches within
 * a namespace, so a chunk written under the wrong one is a passage from another
 * customer's document that retrieval will happily return — and nothing before
 * that point would notice.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let plan;
let planVersion;
let tenant;
let owner;
let agent;
let secondAgent;
let otherTenant;
let otherAgent;
let otherOwner;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
});

/** Upload a file and run it all the way through the pipeline. */
async function ingest(token, { agentId, filename, content, mimeType }) {
  const prepared = await as(token)
    .post('/v1/tenant/uploads')
    .send({ agentId, filename, sizeBytes: content.length, mimeType });
  expect(prepared.status).toBe(201);

  const completed = await request(app)
    .post(`/v1/tenant/uploads/${prepared.body.data.dataSourceId}/content`)
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', mimeType)
    .send(content);
  expect(completed.status).toBe(201);

  const outcome = await runIngestionJob(completed.body.data.jobId);
  return { dataSourceId: completed.body.data.dataSource.id, outcome };
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('parsing pipeline fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `par-plan-${suffix}`, name: 'Parsing Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        maxDataSources: 100,
        storageMbQuota: 20,
        features: {},
      }), include: { limits: true },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `par-co-${suffix}`,
        name: 'Parsing Co',
        status: 'ACTIVE',
        contactEmail: `par-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);

    otherTenant = await prisma.tenant.create({
      data: {
        slug: `par-other-${suffix}`,
        name: 'Other Parsing Co',
        status: 'ACTIVE',
        contactEmail: `par-other-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(otherTenant.id);

    for (const t of [tenant, otherTenant]) {
      await prisma.subscription.create({
        data: {
          tenantId: t.id,
          planId: plan.id,
          planVersionId: planVersion.id,
          status: 'ACTIVE',
          amountMinor: 100_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });
    }

    agent = await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Support', slug: 'support' },
    });
    secondAgent = await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Sales', slug: 'sales' },
    });
    otherAgent = await prisma.agent.create({
      data: { tenantId: otherTenant.id, name: 'Support', slug: 'support' },
    });

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `par-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Par',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
    otherOwner = await prisma.tenantUser.create({
      data: {
        tenantId: otherTenant.id,
        email: `par-other-owner-${suffix}@test.dev`,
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
  await runAsSystem('parsing pipeline teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(async () => {
  await runAsSystem('reset between tests', async () => {
    await prisma.knowledgeChunk.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.ingestionJob.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.dataSource.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================

describe('a document becomes passages', () => {
  it('carries a Word document through to stored chunks', async () => {
    const token = await login(owner.email);

    const { dataSourceId, outcome } = await ingest(token, {
      agentId: agent.id,
      filename: 'handbook.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([
        { kind: 'heading', level: 1, text: 'Refund Policy' },
        { kind: 'heading', level: 2, text: 'Exceptions' },
        { kind: 'paragraph', text: 'Damaged goods may be returned at any time.' },
      ]),
    });

    expect(outcome.outcome).toBe('succeeded');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );

    // The pipeline runs to the end now that Phase 17 registered EMBEDDING.
    expect(source.status).toBe('INDEXED');
    expect(source.chunkCount).toBeGreaterThan(0);
    expect(source.tokenCount).toBeGreaterThan(0);
    expect(source.metadata.parsed.title).toBe('Refund Policy');

    const chunks = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId }, orderBy: { chunkIndex: 'asc' } }),
    );

    expect(chunks.length).toBe(source.chunkCount);
    expect(chunks[0].content).toContain('Damaged goods');
    // The section path is what makes a retrieved passage checkable.
    expect(chunks[0].section).toBe('Refund Policy › Exceptions');
    expect(chunks[0].contentHash).toHaveLength(64);
  });

  it('records the page a PDF passage came from', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'policy.pdf',
      mimeType: 'application/pdf',
      // Two-word headings, because a PDF carries no structure and a single
      // word is indistinguishable from a short line of prose. This is the
      // shape a real document uses.
      content: await makePdf([
        { heading: 'Return Window', lines: ['Returns are accepted within 30 days.'] },
        { heading: 'Warranty Terms', lines: ['The warranty lasts two years from purchase.'] },
      ]),
    });

    const chunks = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    const warranty = chunks.find((chunk) => chunk.content.includes('warranty lasts'));
    expect(warranty.page).toBe(2);
    expect(warranty.section).toBe('Warranty Terms');
  });

  it('keeps each spreadsheet row under its own header', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'plans.xlsx',
      mimeType: XLSX_MIME,
      content: makeXlsx([
        {
          name: 'Pricing',
          rows: [
            ['Plan', 'Price', 'Seats'],
            ['Starter', 999, 3],
            ['Enterprise', 9999, 25],
          ],
        },
      ]),
    });

    const chunks = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    // Without this a question about Enterprise pricing retrieves `9999 | 25`
    // from a passage that never says which plan it is.
    expect(chunks[0].content).toContain('Plan: Enterprise | Price: 9999 | Seats: 25');
  });
});

describe('chunks are scoped where retrieval will look', () => {
  it('writes a namespace that names both the tenant and the agent', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'a.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([{ kind: 'paragraph', text: 'Support answers questions about orders.' }]),
    });

    const chunk = await runAsSystem('read chunk', () =>
      prisma.knowledgeChunk.findFirst({ where: { dataSourceId } }),
    );

    /*
     * Phase 17 searches within a namespace. A chunk under the wrong one is
     * another customer's document that retrieval will return without anything
     * before that point noticing.
     */
    expect(chunk.namespace).toBe(`t_${tenant.id}:a_${agent.id}`);
    expect(chunk.tenantId).toBe(tenant.id);
    expect(chunk.agentId).toBe(agent.id);
  });

  it('separates two agents in the same workspace', async () => {
    const token = await login(owner.email);

    await ingest(token, {
      agentId: agent.id,
      filename: 'support.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([{ kind: 'paragraph', text: 'Support handles refunds and returns.' }]),
    });
    await ingest(token, {
      agentId: secondAgent.id,
      filename: 'sales.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([{ kind: 'paragraph', text: 'Sales handles quotes and contracts.' }]),
    });

    const namespaces = await runAsSystem('read namespaces', () =>
      prisma.knowledgeChunk.findMany({ where: { tenantId: tenant.id }, select: { namespace: true } }),
    );

    // A workspace running a public support bot beside an internal one must not
    // have one answering from the other's documents.
    expect(new Set(namespaces.map((row) => row.namespace)).size).toBe(2);
  });

  it('does not let one workspace read another’s passages', async () => {
    const mine = await login(owner.email);
    const theirs = await login(otherOwner.email);

    const { dataSourceId } = await ingest(mine, {
      agentId: agent.id,
      filename: 'private.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([{ kind: 'paragraph', text: 'Our margin on hardware is eleven per cent.' }]),
    });

    await ingest(theirs, {
      agentId: otherAgent.id,
      filename: 'theirs.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([{ kind: 'paragraph', text: 'Their own unrelated document.' }]),
    });

    const stolen = await as(theirs).get(`/v1/tenant/data-sources/${dataSourceId}/content`);

    // 404, like every other route asked for somebody else's record (Phase 30).
    // It used to answer 200 with an empty document: nothing leaked, but it was
    // the one route that answered differently.
    expect(stolen.status).toBe(404);
    expect(JSON.stringify(stolen.body)).not.toMatch(/eleven per cent/);
  });
});

describe('re-ingesting a document', () => {
  it('replaces the old passages instead of adding to them', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'policy.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([
        { kind: 'heading', level: 1, text: 'Policy' },
        { kind: 'paragraph', text: 'The old rule was a fourteen day return window.' },
      ]),
    });

    const first = await runAsSystem('read first', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    // Run the same job again — what a retry does.
    const job = await runAsSystem('find job', () =>
      prisma.ingestionJob.findFirst({ where: { dataSourceId } }),
    );
    await runAsSystem('requeue', () =>
      prisma.ingestionJob.update({
        where: { id: job.id },
        data: { status: 'QUEUED', attempt: 0, finishedAt: null, nextRunAt: new Date() },
      }),
    );
    await runIngestionJob(job.id);

    const second = await runAsSystem('read second', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    /*
     * Appending would leave the agent answering from text no longer in the
     * customer's document — confident, traceable to a file that does not say
     * it, and the worst kind of wrong.
     */
    expect(second).toHaveLength(first.length);
    expect(second[0].contentHash).toBe(first[0].contentHash);
  });

  it('removes the passages when the document is removed', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'temporary.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([{ kind: 'paragraph', text: 'This document will be deleted shortly.' }]),
    });

    await request(app)
      .delete(`/v1/tenant/data-sources/${dataSourceId}`)
      .set('Authorization', `Bearer ${token}`);

    const remaining = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );

    // The row is soft-deleted; the passages are not, because a soft-deleted
    // document that still retrieves is a document that was not deleted.
    expect(remaining).toEqual([]);
  });
});

describe('a file that cannot be read', () => {
  it('fails once, permanently, with a message the customer can act on', async () => {
    const token = await login(owner.email);

    const { dataSourceId, outcome } = await ingest(token, {
      agentId: agent.id,
      filename: 'broken.docx',
      mimeType: DOCX_MIME,
      // A real zip that is not a Word document: past the upload's type check,
      // so the parser is what has to say no.
      content: makeNotReallyOoxml(),
    });

    expect(outcome.outcome).toBe('dead');

    const source = await runAsSystem('read source', () =>
      prisma.dataSource.findUnique({ where: { id: dataSourceId } }),
    );

    expect(source.status).toBe('FAILED');
    // Not "an error occurred": something that tells them what to do next.
    expect(source.statusMessage).toMatch(/corrupt|\.doc|Word/i);

    const job = await runAsSystem('read job', () =>
      prisma.ingestionJob.findFirst({ where: { dataSourceId } }),
    );
    // One attempt. A corrupt file is still corrupt in four minutes.
    expect(job.attempt).toBe(1);
    expect(job.status).toBe('DEAD');
  });

  it('leaves no half-written passages behind', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'broken.xlsx',
      mimeType: XLSX_MIME,
      content: makeNotReallyOoxml(),
    });

    const chunks = await runAsSystem('read chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId } }),
    );
    expect(chunks).toEqual([]);
  });

  it('refuses at upload a file whose bytes are not what its name says (security phase)', async () => {
    const token = await login(owner.email);
    const content = Buffer.from('<html><script>alert(1)</script></html>');
    const prepared = await as(token)
      .post('/v1/tenant/uploads')
      .send({ agentId: agent.id, filename: 'invoice.docx', sizeBytes: content.length, mimeType: DOCX_MIME });
    expect(prepared.status).toBe(201);
    const sent = await request(app)
      .post(`/v1/tenant/uploads/${prepared.body.data.dataSourceId}/content`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', DOCX_MIME)
      .send(content);
    expect(sent.status).toBe(422);
    expect(sent.body.error.message).toMatch(/do not match its type/);
  });
});

describe('showing a customer what was learned', () => {
  it('returns the passages a document became', async () => {
    const token = await login(owner.email);

    const { dataSourceId } = await ingest(token, {
      agentId: agent.id,
      filename: 'guide.docx',
      mimeType: DOCX_MIME,
      content: makeDocx([
        { kind: 'heading', level: 1, text: 'Getting Started' },
        { kind: 'paragraph', text: 'Open the app and sign in with your work email.' },
      ]),
    });

    const res = await as(token).get(`/v1/tenant/data-sources/${dataSourceId}/content`);

    expect(res.status).toBe(200);
    expect(res.body.data.parsed.title).toBe('Getting Started');
    expect(res.body.data.chunks[0].content).toContain('work email');
    // The blocks are deliberately not returned — a large document is megabytes
    // of them, and the chunks are what retrieval will use.
    expect(res.body.data.parsed.blocks).toBeUndefined();
  });
});
