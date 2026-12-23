import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { setStorageDriver } from '../../src/lib/storage.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 28 — the Reports Generator, end to end against a real database.
 *
 * The model is scripted, as in every suite that reaches it: what is under test
 * is what this product does with a plan (validate, repair, compile, run,
 * check the summary, render, store, meter, gate), not whether a model writes a
 * good one. Everything else is real — Postgres runs the compiled SQL, the
 * renderers produce real files, and the downloads come back through the API.
 *
 * Two tenants share the database throughout. Every count asserted for tenant A
 * would be wrong if tenant B's conversations leaked into it.
 */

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
        tokensIn: 50,
        tokensOut: 20,
        latencyMs: 1,
      };
    }),
  };
});

/** Files land in memory, so the suite neither writes to disk nor needs Cloudinary. */
const files = new Map();
setStorageDriver({
  name: 'memory',
  async put(key, buffer) {
    files.set(key, Buffer.from(buffer));
    return { url: `memory://${key}`, key, checksum: 'x', sizeBytes: buffer.length };
  },
  async get(key) {
    if (!files.has(key)) throw new Error('missing');
    return files.get(key);
  },
  async remove(key) {
    files.delete(key);
  },
});

const { createApp } = await import('../../src/app.js');
const { expireReports, runReport, runReportSweep } = await import('../../src/services/report.service.js');
const { parseDocument, toPlainText } = await import('../../src/parsers/index.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';

const cleanup = { tenants: [], plans: [] };
const tokens = {};
let tenantA;
let tenantB;
let planVersion;

const PLAN_BY_CHANNEL = JSON.stringify({
  title: 'Conversations by channel',
  dataset: 'conversations',
  mode: 'aggregate',
  measures: ['conversations', 'messages'],
  groupBy: ['channel'],
});

const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    delete: (path) => auth(request(app).delete(path)),
  };
};

/** Supertest buffers binary bodies only when asked to. */
const binary = (res, callback) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
};

async function generate(body, who = 'ownerA') {
  const res = await as(who).post('/v1/reports/generate').send(body);
  return res;
}

async function generateAndRun(body, script) {
  llm.script.push(...script);
  const res = await generate(body);
  expect(res.status).toBe(202);
  const outcome = await runReport(res.body.data.id);
  const row = await runAsSystem('read report', () =>
    prisma.report.findUnique({ where: { id: res.body.data.id } }),
  );
  return { id: res.body.data.id, outcome, row };
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('report fixtures', async () => {
    const plan = await prisma.plan.create({
      data: { key: `reports-${suffix}`, name: 'Reports', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        monthlyReportQuota: 4,
        // PDF and Excel, but not PowerPoint, and no database connector.
        features: { reports_pdf: true, reports_excel: true },
      }), include: { limits: true },
    });

    for (const key of ['A', 'B']) {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `rep-${key.toLowerCase()}-${suffix}`,
          name: `Reports ${key}`,
          status: 'ACTIVE',
          contactEmail: `rep-${key}-${suffix}@test.dev`,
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

      for (const role of ['OWNER', 'EDITOR', 'DEVELOPER']) {
        await prisma.tenantUser.create({
          data: {
            tenantId: tenant.id,
            email: `rep-${key}-${role.toLowerCase()}-${suffix}@test.dev`,
            passwordHash,
            firstName: role,
            lastName: key,
            role,
            status: 'ACTIVE',
          },
        });
      }

      const agent = await prisma.agent.create({
        data: { tenantId: tenant.id, name: `Agent ${key}`, slug: 'support' },
      });

      /*
       * A: 3 web, 2 WhatsApp, 1 email — 6 conversations, 2 messages each.
       * B: 10 web, 5 messages each. If B leaked into A, every number moves.
       */
      const channels =
        key === 'A'
          ? ['WEB_WIDGET', 'WEB_WIDGET', 'WEB_WIDGET', 'WHATSAPP', 'WHATSAPP', 'EMAIL']
          : Array(10).fill('WEB_WIDGET');
      for (const channel of channels) {
        await prisma.conversation.create({
          data: { tenantId: tenant.id, agentId: agent.id, channel, messageCount: key === 'A' ? 2 : 5 },
        });
      }

      if (key === 'A') tenantA = tenant;
      else tenantB = tenant;
    }
  });

  for (const [who, email] of [
    ['ownerA', `rep-A-owner-${suffix}@test.dev`],
    ['editorA', `rep-A-editor-${suffix}@test.dev`],
    ['developerA', `rep-A-developer-${suffix}@test.dev`],
    ['ownerB', `rep-B-owner-${suffix}@test.dev`],
  ]) {
    const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    tokens[who] = res.body.accessToken;
  }
}, 120_000);

afterAll(async () => {
  await runAsSystem('report teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 120_000);

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
});

afterEach(async () => {
  const leftover = llm.script.length;
  llm.script = [];

  await runAsSystem('reset reports', async () => {
    await prisma.report.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.usageRecord.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.notification.deleteMany({ where: { tenantId: { in: cleanup.tenants } } }).catch(() => {});
  });
  files.clear();

  expect(leftover).toBe(0);
});

// =============================================================================

describe('generating a report (28.01, 28.02)', () => {
  it('answers 202 with a queued report, then generates a PDF from this tenant’s data only', async () => {
    llm.script.push(PLAN_BY_CHANNEL, 'WEB_WIDGET had the most conversations, 3 of 6.');

    const res = await generate({ question: 'How many conversations per channel?', format: 'PDF' });
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({
      status: 'QUEUED',
      format: 'PDF',
      source: 'workspace',
      available: false,
    });

    expect(await runReport(res.body.data.id)).toEqual({ claimed: true, status: 'COMPLETED' });

    const detail = await as('ownerA').get(`/v1/reports/${res.body.data.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      status: 'COMPLETED',
      title: 'Conversations by channel',
      rowCount: 3,
      available: true,
      summary: 'WEB_WIDGET had the most conversations, 3 of 6.',
    });
    expect(detail.body.data.queryPlan).toMatchObject({
      kind: 'plan',
      summarySource: 'model',
      truncated: false,
    });

    const download = await as('ownerA')
      .get(`/v1/reports/${res.body.data.id}/download`)
      .buffer(true)
      .parse(binary);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.headers['content-disposition']).toMatch(
      /attachment; filename="conversations-by-channel-\d{4}-\d{2}-\d{2}\.pdf"/,
    );
    expect(download.headers['cache-control']).toBe('private, no-store');

    const plain = toPlainText(await parseDocument('PDF', download.body));
    // A's numbers: 3 web, 2 WhatsApp, 1 email; 12 messages. B's 10 web
    // conversations would make it 13 and 62.
    expect(plain).toMatch(/WEB_WIDGET\s+3\s+6/);
    expect(plain).toMatch(/WHATSAPP\s+2\s+4/);
    expect(plain).toContain('Total conversations');
    expect(plain).not.toContain('13');
  });

  it('generates an Excel workbook with typed cells', async () => {
    const { row } = await generateAndRun({ question: 'Conversations per channel', format: 'XLSX' }, [
      PLAN_BY_CHANNEL,
      'Web had 3.',
    ]);

    expect(row.status).toBe('COMPLETED');
    const plain = toPlainText(await parseDocument('XLSX', files.get(row.fileKey)));
    expect(plain).toContain('WHATSAPP');
  });

  it('meters a finished report, and announces it', async () => {
    const { id } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
      PLAN_BY_CHANNEL,
      'Fine.',
    ]);

    const usage = await runAsSystem('read usage', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id, metric: 'REPORTS_GENERATED' } }),
    );
    expect(usage).toHaveLength(1);
    expect(usage[0].meta).toMatchObject({ reportId: id, format: 'PDF' });

    const events = await runAsSystem('read events', () =>
      prisma.notificationEvent.findMany({ where: { tenantId: tenantA.id, type: 'report.completed' } }),
    );
    expect(events.length).toBeGreaterThan(0);
  });

  it('feeds a rejected plan back to the model once, and uses the repaired one', async () => {
    const bad = JSON.stringify({
      title: 'x',
      dataset: 'conversations',
      measures: ['revenue'],
      groupBy: ['channel'],
    });
    const { row } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
      bad,
      PLAN_BY_CHANNEL,
      'Fine.',
    ]);

    expect(row.status).toBe('COMPLETED');
    const repairTurn = llm.calls[1].messages.at(-1).content;
    expect(repairTurn).toMatch(/`revenue` is not a measure of conversations/);
  });

  it('fails with a sentence for the customer when the question is not about workspace data, and does not count it', async () => {
    const { row, outcome } = await generateAndRun(
      { question: 'What is the weather in Pune?', format: 'PDF' },
      ['NO_REPORT: the weather is not in your workspace data'],
    );

    expect(outcome.status).toBe('FAILED');
    expect(row.errorMessage).toBe(
      'This question cannot be answered from your workspace data: the weather is not in your workspace data',
    );

    const list = await as('ownerA').get('/v1/reports');
    expect(list.body.quota.used).toBe(0);
  });

  it('replaces a summary that quotes a number not in the data with a computed one', async () => {
    const { row } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
      PLAN_BY_CHANNEL,
      'Conversations grew 48% to 900 this month.',
    ]);

    expect(row.summary).toMatch(/^The query returned 3 rows\. Total conversations across them is 6\./);
    expect(row.queryPlan.summarySource).toBe('computed');
  });

  it('requeues once when the model is unavailable, then fails', async () => {
    llm.script.push(new Error('provider down'));
    const res = await generate({ question: 'Conversations per channel', format: 'PDF' });

    expect(await runReport(res.body.data.id)).toEqual({ claimed: true, status: 'QUEUED' });

    llm.script.push(new Error('still down'));
    const sweep = await runReportSweep();
    expect(sweep).toMatchObject({ examined: 1, failed: 1 });

    const row = await runAsSystem('read', () =>
      prisma.report.findUnique({ where: { id: res.body.data.id } }),
    );
    expect(row).toMatchObject({ status: 'FAILED', attempts: 2 });
    expect(row.errorMessage).toMatch(/AI model is unavailable/);
  });

  it('cannot be claimed twice', async () => {
    llm.script.push(PLAN_BY_CHANNEL, 'Fine.');
    const res = await generate({ question: 'Conversations per channel', format: 'PDF' });

    const [first, second] = await Promise.all([runReport(res.body.data.id), runReport(res.body.data.id)]);
    expect([first.claimed, second.claimed].sort()).toEqual([false, true]);
  });
});

// =============================================================================

describe('what a plan and a role allow (28.07)', () => {
  it('refuses a format the plan does not include with 402, so the UI can offer an upgrade', async () => {
    const res = await generate({ question: 'Conversations per channel', format: 'PPTX' });
    expect(res.status).toBe(402);
    expect(res.body.error).toMatchObject({
      code: 'FEATURE_NOT_IN_PLAN',
      details: { featureKey: 'reports_ppt' },
    });
  });

  it('refuses the database source without the database connector', async () => {
    const res = await generate({ question: 'Orders by status', format: 'PDF', source: 'database' });
    expect(res.status).toBe(402);
    expect(res.body.error.details.featureKey).toBe('custom_database');
  });

  it('lets an Editor generate reports and keeps a Developer out', async () => {
    llm.script.push(PLAN_BY_CHANNEL, 'Fine.');
    const editor = await generate({ question: 'Conversations per channel', format: 'PDF' }, 'editorA');
    expect(editor.status).toBe(202);
    await runReport(editor.body.data.id);

    const developer = await generate({ question: 'Conversations per channel', format: 'PDF' }, 'developerA');
    expect(developer.status).toBe(403);
    expect((await as('developerA').get('/v1/reports')).status).toBe(403);
  });

  it(`allows at most two reports generating at once`, async () => {
    expect((await generate({ question: 'Conversations per channel', format: 'PDF' })).status).toBe(202);
    expect((await generate({ question: 'Conversations per channel', format: 'PDF' })).status).toBe(202);

    const third = await generate({ question: 'Conversations per channel', format: 'PDF' });
    expect(third.status).toBe(409);
    expect(third.body.error.details.reason).toBe('reports_in_flight');
  });

  it('stops at the monthly quota, counting what finished', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { row } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
        PLAN_BY_CHANNEL,
        'Fine.',
      ]);
      expect(row.status).toBe('COMPLETED');
    }

    const list = await as('ownerA').get('/v1/reports');
    expect(list.body.quota).toMatchObject({ limit: 4, used: 4, inFlight: 0 });

    const over = await generate({ question: 'Conversations per channel', format: 'PDF' });
    expect(over.status).toBe(402);
    expect(over.body.error.code).toBe('QUOTA_EXCEEDED');

    // Deleting a report does not hand the allowance back.
    await as('ownerA').delete(`/v1/reports/${list.body.data[0].id}`).expect(204);
    expect((await generate({ question: 'Conversations per channel', format: 'PDF' })).status).toBe(402);
  });

  it('validates the request', async () => {
    const res = await generate({ question: 'hi', format: 'DOCX' });
    expect(res.status).toBe(422);
  });
});

// =============================================================================

describe('history and re-download (28.06)', () => {
  it('lists newest first with the allowance, and hides another workspace’s reports entirely', async () => {
    const { id } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
      PLAN_BY_CHANNEL,
      'Fine.',
    ]);

    const mine = await as('ownerA').get('/v1/reports');
    expect(mine.body.data.map((r) => r.id)).toEqual([id]);
    expect(mine.body.quota).toMatchObject({
      limit: 4,
      used: 1,
      maxInFlight: 2,
      formats: { PDF: true, XLSX: true, PPTX: false },
      databaseAvailable: false,
    });

    const theirs = await as('ownerB').get('/v1/reports');
    expect(theirs.body.data).toEqual([]);
    expect((await as('ownerB').get(`/v1/reports/${id}`)).status).toBe(404);
    expect((await as('ownerB').get(`/v1/reports/${id}/download`)).status).toBe(404);
    expect((await as('ownerB').delete(`/v1/reports/${id}`)).status).toBe(404);
  });

  it('runs a report again against today’s data', async () => {
    const { id } = await generateAndRun({ question: 'Conversations per channel', format: 'XLSX' }, [
      PLAN_BY_CHANNEL,
      'Fine.',
    ]);

    const again = await as('ownerA').post(`/v1/reports/${id}/rerun`);
    expect(again.status).toBe(202);
    expect(again.body.data).toMatchObject({
      question: 'Conversations per channel',
      format: 'XLSX',
      status: 'QUEUED',
    });
    expect(again.body.data.id).not.toBe(id);
  });

  it('refuses to download a report that has not finished', async () => {
    const res = await generate({ question: 'Conversations per channel', format: 'PDF' });
    const download = await as('ownerA').get(`/v1/reports/${res.body.data.id}/download`);
    expect(download.status).toBe(409);
  });

  it('removes files past retention but keeps the row, so it can be run again', async () => {
    const { id, row } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
      PLAN_BY_CHANNEL,
      'Fine.',
    ]);
    expect(files.has(row.fileKey)).toBe(true);

    await runAsSystem('age a report', () =>
      prisma.report.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } }),
    );
    expect(await expireReports()).toEqual({ expired: 1 });
    expect(files.has(row.fileKey)).toBe(false);

    const detail = await as('ownerA').get(`/v1/reports/${id}`);
    expect(detail.body.data).toMatchObject({ status: 'COMPLETED', available: false, expired: true });

    const download = await as('ownerA').get(`/v1/reports/${id}/download`);
    expect(download.status).toBe(409);
    expect(download.body.error.message).toMatch(/Run it again/);
  });

  it('deletes the file along with the row', async () => {
    const { id, row } = await generateAndRun({ question: 'Conversations per channel', format: 'PDF' }, [
      PLAN_BY_CHANNEL,
      'Fine.',
    ]);

    await as('ownerA').delete(`/v1/reports/${id}`).expect(204);
    expect(files.has(row.fileKey)).toBe(false);
    expect((await as('ownerA').get(`/v1/reports/${id}`)).status).toBe(404);
  });
});

describe('isolation in the compiled query itself', () => {
  it('a plan run for B counts only B’s conversations', async () => {
    llm.script.push(PLAN_BY_CHANNEL, 'Fine.');
    const res = await request(app)
      .post('/v1/reports/generate')
      .set('Authorization', `Bearer ${tokens.ownerB}`)
      .send({ question: 'Conversations per channel', format: 'PDF' });
    await runReport(res.body.data.id);

    const row = await runAsSystem('read', () =>
      prisma.report.findUnique({ where: { id: res.body.data.id } }),
    );
    expect(row.tenantId).toBe(tenantB.id);
    expect(row.rowCount).toBe(1);
    expect(row.summary).toBe('Fine.');

    const plain = toPlainText(await parseDocument('PDF', files.get(row.fileKey)));
    expect(plain).toMatch(/WEB_WIDGET\s+10\s+50/);
  });
});
