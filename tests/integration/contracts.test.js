import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { setStorageDriver } from '../../src/lib/storage.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 4, module 4.11 — the contract lifecycle end to end.
 *
 * A contract is the document a customer is legally bound by, so these lean
 * hardest on the things that would make one worthless: a body that can change
 * after signature, a signing link that outlives its purpose, a status that can
 * move backwards, and a price that does not match the agreement.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let sales;
let finance;
let superAdmin;
let plan;
let planVersion;
let template;
const cleanup = { leads: [], contracts: [], tenants: [] };

/** In-memory storage so the suite writes no files. */
const files = new Map();
setStorageDriver({
  name: 'memory',
  async put(key, buffer) {
    files.set(key, buffer);
    return { url: `memory://${key}`, key, checksum: 'x'.repeat(64), sizeBytes: buffer.length };
  },
  async get(key) {
    return files.get(key);
  },
  async remove(key) {
    files.delete(key);
  },
});

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

async function seedLead(stage = 'CONTACTED') {
  const lead = await runAsSystem('fixture', () =>
    prisma.lead.create({
      data: {
        companyName: `Contract Co ${Math.random().toString(36).slice(2, 8)}`,
        contactName: 'Cora Contract',
        email: `contract-${Math.random().toString(36).slice(2, 10)}@test.dev`,
        stage,
        ownerId: sales.id,
      },
    }),
  );
  cleanup.leads.push(lead.id);
  return lead;
}

/** Draft → sent, returning both the contract and its signing token. */
async function draftAndSend(token, overrides = {}) {
  const lead = await seedLead();
  const created = await request(app)
    .post('/v1/admin/contracts')
    .set('Authorization', `Bearer ${token}`)
    .send({ leadId: lead.id, planId: plan.id, templateKey: template.key, ...overrides });

  cleanup.contracts.push(created.body.data.id);

  const sent = await request(app)
    .post(`/v1/admin/contracts/${created.body.data.id}/send`)
    .set('Authorization', `Bearer ${token}`)
    .send({});

  const link = /contracts\/sign\/([^\s"<]+)/.exec(sentMailbox.at(-1)?.html ?? '')?.[1];
  return { lead, contract: sent.body.data, signingToken: link };
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('contract test fixtures', async () => {
    sales = await prisma.adminStaff.create({
      data: {
        email: `c-sales-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sal',
        lastName: 'Es',
        role: 'SALES',
        status: 'ACTIVE',
      },
    });
    finance = await prisma.adminStaff.create({
      data: {
        email: `c-finance-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Fin',
        lastName: 'Ance',
        role: 'FINANCE_ADMIN',
        status: 'ACTIVE',
      },
    });
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `c-super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Su',
        lastName: 'Per',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });

    plan = await prisma.plan.create({
      data: { key: `contract-plan-${suffix}`, name: 'Growth (contract test)', currency: 'INR' },
    });
    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 3_999_900,
        yearlyPriceMinor: 39_999_000,
        setupFeeMinor: 9_999_900,
      },
    });

    template = await prisma.contractTemplate.create({
      data: {
        key: `msa-${suffix}`,
        version: 1,
        name: 'Test MSA',
        isActive: true,
        bodyMarkdown:
          '# 1. Services\n\nThe Provider will serve **{{CUSTOMER_NAME}}** on the {{PLAN_NAME}} plan ' +
          'for {{TERM_MONTHS}} months.\n\n## 2. Fees\n\nSetup {{SETUP_FEE}}, then {{RECURRING_AMOUNT}}.',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('contract test teardown', async () => {
    await prisma.contract.deleteMany({ where: { id: { in: cleanup.contracts } } });
    await prisma.lead.deleteMany({ where: { id: { in: cleanup.leads } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.contractTemplate.deleteMany({ where: { id: template?.id } });
    await prisma.planVersion.deleteMany({ where: { id: planVersion?.id } });
    await prisma.plan.deleteMany({ where: { id: plan?.id } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [sales?.id, finance?.id, superAdmin?.id].filter(Boolean) } },
    });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
});

// -----------------------------------------------------------------------------

describe('generation (modules 4.02, 4.10)', () => {
  it('drafts a contract priced from the plan', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    const res = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: lead.id, planId: plan.id, templateKey: template.key });

    expect(res.status).toBe(201);
    cleanup.contracts.push(res.body.data.id);

    expect(res.body.data).toMatchObject({
      status: 'DRAFT',
      setupFeeMinor: 9_999_900,
      recurringAmountMinor: 3_999_900,
      isCustomPricing: false,
    });
    expect(res.body.data.number).toMatch(/^CTR-\d{4}-\d{4}$/);
  });

  it('uses the yearly price when billed annually', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    const res = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: lead.id, planId: plan.id, templateKey: template.key, billingCycle: 'YEARLY' });

    cleanup.contracts.push(res.body.data.id);
    expect(res.body.data.recurringAmountMinor).toBe(39_999_000);
  });

  it('flags a negotiated price as custom, so Finance knows it was not list price', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    const res = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: lead.id, planId: plan.id, templateKey: template.key, setupFeeMinor: 5_000_000 });

    cleanup.contracts.push(res.body.data.id);
    expect(res.body.data.isCustomPricing).toBe(true);
    expect(res.body.data.setupFeeMinor).toBe(5_000_000);

    const audit = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'contract.created', entityId: res.body.data.id },
      }),
    );
    expect(audit.reason).toBe('custom negotiated pricing');
  });

  it('rejects a fractional amount rather than rounding somebody’s money', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    const res = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: lead.id, planId: plan.id, templateKey: template.key, setupFeeMinor: 99999.5 });

    expect(res.status).toBe(422);
  });

  it('requires exactly one of leadId or tenantId', async () => {
    const token = await login(sales.email);

    const neither = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: plan.id });
    expect(neither.status).toBe(422);
  });

  it('refuses to draft a contract for a lost lead', async () => {
    const token = await login(sales.email);
    const lead = await seedLead('LOST');

    const res = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: lead.id, planId: plan.id, templateKey: template.key });

    expect(res.status).toBe(409);
  });

  it('gives concurrent drafts distinct numbers', async () => {
    const token = await login(sales.email);
    const leads = await Promise.all([seedLead(), seedLead(), seedLead()]);

    const results = await Promise.all(
      leads.map((lead) =>
        request(app)
          .post('/v1/admin/contracts')
          .set('Authorization', `Bearer ${token}`)
          .send({ leadId: lead.id, planId: plan.id, templateKey: template.key }),
      ),
    );

    const numbers = results.map((r) => r.body.data.number);
    cleanup.contracts.push(...results.map((r) => r.body.data.id));

    expect(new Set(numbers).size).toBe(numbers.length);
  });
});

describe('access control', () => {
  it('lets Finance read but not create', async () => {
    const token = await login(finance.email);

    expect(
      (await request(app).get('/v1/admin/contracts').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(200);

    const lead = await seedLead();
    const write = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ leadId: lead.id, planId: plan.id, templateKey: template.key });

    expect(write.status).toBe(403);
  });

  it('keeps templates to Super Admin', async () => {
    const salesToken = await login(sales.email);
    const superToken = await login(superAdmin.email);

    const bySales = await request(app)
      .post('/v1/admin/contracts/templates')
      .set('Authorization', `Bearer ${salesToken}`)
      .send({ key: `sneaky-${suffix}`, name: 'Sneaky', bodyMarkdown: '# Terms\n\nAll your base.' });
    expect(bySales.status).toBe(403);

    const bySuper = await request(app)
      .post('/v1/admin/contracts/templates')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ key: `legit-${suffix}`, name: 'Legit', bodyMarkdown: '# Terms\n\nProper wording here.' });
    expect(bySuper.status).toBe(201);

    await runAsSystem('cleanup', () =>
      prisma.contractTemplate.deleteMany({ where: { key: `legit-${suffix}` } }),
    );
  });

  it('rejects a template using constructs the renderer cannot draw', async () => {
    const token = await login(superAdmin.email);

    const res = await request(app)
      .post('/v1/admin/contracts/templates')
      .set('Authorization', `Bearer ${token}`)
      .send({
        key: `bad-${suffix}`,
        name: 'Bad',
        bodyMarkdown: '# Terms\n\n| a | b |\n| - | - |\n| 1 | 2 |',
      });

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error.details)).toMatch(/tables are not supported/i);
  });
});

describe('sending (modules 4.04, 4.05)', () => {
  it('sends, emails a signing link, and freezes the body', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    expect(contract.status).toBe('SENT');
    expect(signingToken).toBeTruthy();
    expect(contract.bodySnapshot).toContain('The Provider will serve');
    // Variables resolved at send time, not left as placeholders.
    expect(contract.bodySnapshot).not.toContain('{{CUSTOMER_NAME}}');
    expect(sentMailbox.some((m) => m.subject.includes('ready to sign'))).toBe(true);
  });

  it('stores a PDF version on send', async () => {
    const token = await login(sales.email);
    const { contract } = await draftAndSend(token);

    const documents = await runAsSystem('verify', () =>
      prisma.contractDocument.findMany({ where: { contractId: contract.id } }),
    );
    expect(documents).toHaveLength(1);
    expect(documents[0].version).toBe(1);
  });

  it('refuses to send twice', async () => {
    const token = await login(sales.email);
    const { contract } = await draftAndSend(token);

    const again = await request(app)
      .post(`/v1/admin/contracts/${contract.id}/send`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(again.status).toBe(409);
    expect(again.body.error.details.from).toBe('SENT');
  });
});

describe('the signing link (module 4.03)', () => {
  it('shows the customer the agreement and marks it viewed', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    const res = await request(app).get(`/v1/contracts/sign/${signingToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.number).toBe(contract.number);
    expect(res.body.data.pricing.length).toBeGreaterThan(0);

    const after = await runAsSystem('verify', () =>
      prisma.contract.findUnique({ where: { id: contract.id } }),
    );
    expect(after.status).toBe('VIEWED');
    expect(after.viewedAt).not.toBeNull();
  });

  it('never exposes internal plumbing to the signer', async () => {
    const token = await login(sales.email);
    const { signingToken } = await draftAndSend(token);

    const res = await request(app).get(`/v1/contracts/sign/${signingToken}`);
    const payload = JSON.stringify(res.body);

    expect(payload).not.toContain('signingTokenHash');
    expect(payload).not.toContain('createdById');
    expect(payload).not.toContain('leadId');
  });

  it('rejects an invented token', async () => {
    const res = await request(app).get(`/v1/contracts/sign/${'z'.repeat(43)}`);
    expect(res.status).toBe(404);
  });

  it('signs, and records the evidence around the signature', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    const res = await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      // A real browser always sends one, and the signature record is weaker
      // without it — so the test signs the way a customer actually would.
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TestBrowser/1.0')
      .send({ signerName: 'Cora Contract', agreedToTerms: true });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SIGNED');

    const signed = await runAsSystem('verify', () =>
      prisma.contract.findUnique({ where: { id: contract.id } }),
    );

    expect(signed.signerName).toBe('Cora Contract');
    expect(signed.signatureType).toBe('E_SIGNATURE');
    expect(signed.signedAt).not.toBeNull();
    expect(signed.signedIpAddress).toBeTruthy();
    expect(signed.signedUserAgent).toBeTruthy();
    // The hash binds the signature to the exact text that was shown.
    expect(signed.customTerms.signedBodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('spends the link — it cannot be used twice', async () => {
    const token = await login(sales.email);
    const { signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    const again = await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true });

    expect(again.status).toBe(404);
  });

  it('will not sign without accepting the terms', async () => {
    const token = await login(sales.email);
    const { signingToken } = await draftAndSend(token);

    const res = await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: false });

    expect(res.status).toBe(422);
  });

  it('refuses an expired signing link', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    await runAsSystem('expire the offer', () =>
      prisma.contract.update({
        where: { id: contract.id },
        data: { expiresAt: new Date(Date.now() - 86_400_000) },
      }),
    );

    const res = await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true });

    expect(res.status).toBe(409);

    const after = await runAsSystem('verify', () =>
      prisma.contract.findUnique({ where: { id: contract.id } }),
    );
    expect(after.status).toBe('EXPIRED');
  });

  it('refuses a link for a cancelled contract', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/admin/contracts/${contract.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Deal restructured' })
      .expect(200);

    const res = await request(app).get(`/v1/contracts/sign/${signingToken}`);
    expect(res.status).toBe(404);
  });
});

describe('signature side effects (modules 4.09, 4.12)', () => {
  it('advances the lead to SIGNED, which is what unlocks activation', async () => {
    const token = await login(sales.email);
    const { lead, signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    const after = await runAsSystem('verify', () => prisma.lead.findUnique({ where: { id: lead.id } }));
    expect(after.stage).toBe('SIGNED');

    // And that is exactly the state Phase 3's conversion requires.
    const converted = await request(app)
      .post(`/v1/admin/leads/${lead.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(converted.status).toBe(201);
    cleanup.tenants.push(converted.body.data.id);
    expect(converted.body.data.status).toBe('PENDING');
  });

  it('emails the customer and the internal team separately', async () => {
    const token = await login(sales.email);
    const { signingToken } = await draftAndSend(token);
    sentMailbox.length = 0;

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    expect(sentMailbox.some((m) => m.subject.startsWith('Signed —'))).toBe(true);
    expect(sentMailbox.some((m) => m.subject.startsWith('Contract signed:'))).toBe(true);
  });

  it('stores a second, countersigned PDF version', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    const documents = await runAsSystem('verify', () =>
      prisma.contractDocument.findMany({
        where: { contractId: contract.id },
        orderBy: { version: 'asc' },
      }),
    );

    expect(documents.map((d) => d.version)).toEqual([1, 2]);
    expect(documents[1].signatureType).toBe('E_SIGNATURE');
  });

  it('audits every step of the lifecycle', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);
    await request(app).get(`/v1/contracts/sign/${signingToken}`);
    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true });

    const entries = await runAsSystem('verify', () =>
      prisma.auditLog.findMany({
        where: { entityType: 'Contract', entityId: contract.id },
        orderBy: { createdAt: 'asc' },
      }),
    );

    expect(entries.map((e) => e.action)).toEqual([
      'contract.created',
      'contract.sent',
      'contract.viewed',
      'contract.signed',
    ]);
  });
});

describe('signed contracts are immutable', () => {
  it('cannot be cancelled after signature', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    const res = await request(app)
      .post(`/v1/admin/contracts/${contract.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Changed our mind' });

    expect(res.status).toBe(409);
    expect(res.body.error.details.allowed).toEqual([]);
  });

  it('re-renders the signed body, never the current template', async () => {
    const token = await login(sales.email);
    const { contract, signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    // Someone edits the template afterwards…
    await runAsSystem('edit the template', () =>
      prisma.contractTemplate.update({
        where: { id: template.id },
        data: { bodyMarkdown: '# 1. Services\n\nCompletely different terms.' },
      }),
    );

    const signed = await runAsSystem('verify', () =>
      prisma.contract.findUnique({ where: { id: contract.id } }),
    );

    // …and what the customer signed is unchanged.
    expect(signed.bodySnapshot).toContain('The Provider will serve');
    expect(signed.bodySnapshot).not.toContain('Completely different terms');

    await runAsSystem('restore the template', () =>
      prisma.contractTemplate.update({
        where: { id: template.id },
        data: {
          bodyMarkdown:
            '# 1. Services\n\nThe Provider will serve **{{CUSTOMER_NAME}}** on the {{PLAN_NAME}} plan ' +
            'for {{TERM_MONTHS}} months.\n\n## 2. Fees\n\nSetup {{SETUP_FEE}}, then {{RECURRING_AMOUNT}}.',
        },
      }),
    );
  });
});

describe('PDF output', () => {
  it('returns a real PDF', async () => {
    const token = await login(sales.email);
    const { contract } = await draftAndSend(token);

    const res = await request(app)
      .get(`/v1/admin/contracts/${contract.id}/pdf`)
      .set('Authorization', `Bearer ${token}`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('downloading does not add a version to the document history', async () => {
    const token = await login(sales.email);
    const { contract } = await draftAndSend(token);

    const before = await runAsSystem('count versions', () =>
      prisma.contractDocument.count({ where: { contractId: contract.id } }),
    );

    for (let i = 0; i < 3; i += 1) {
      await request(app)
        .get(`/v1/admin/contracts/${contract.id}/pdf`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
    }

    const after = await runAsSystem('count versions', () =>
      prisma.contractDocument.count({ where: { contractId: contract.id } }),
    );

    // Reading a document is not issuing one. Versions exist to answer "what did
    // we actually send them?" — a download must not pollute that.
    expect(after).toBe(before);
  });
});

describe('renewal reminders (module 4.06)', () => {
  it('warns once at T-30 and once at T-7, and never twice', async () => {
    const token = await login(superAdmin.email);
    const { contract, signingToken } = await draftAndSend(token);

    await request(app)
      .post(`/v1/contracts/sign/${signingToken}`)
      .send({ signerName: 'Cora Contract', agreedToTerms: true })
      .expect(200);

    // Term ends in 20 days: inside the T-30 window, outside T-7.
    await runAsSystem('bring the end date forward', () =>
      prisma.contract.update({
        where: { id: contract.id },
        data: { endsAt: new Date(Date.now() + 20 * 86_400_000) },
      }),
    );

    const first = await request(app)
      .post('/v1/admin/contracts/jobs/renewal-reminders')
      .set('Authorization', `Bearer ${token}`);

    expect(first.body.results.some((r) => r.contractId === contract.id && r.window === 'T-30')).toBe(true);

    // Running it again must not re-warn — the sweep has to be safe to run hourly.
    const second = await request(app)
      .post('/v1/admin/contracts/jobs/renewal-reminders')
      .set('Authorization', `Bearer ${token}`);

    expect(second.body.results.some((r) => r.contractId === contract.id)).toBe(false);
  });

  it('expires contracts whose signing window has closed', async () => {
    const token = await login(superAdmin.email);
    const { contract } = await draftAndSend(token);

    await runAsSystem('close the window', () =>
      prisma.contract.update({
        where: { id: contract.id },
        data: { expiresAt: new Date(Date.now() - 86_400_000) },
      }),
    );

    const res = await request(app)
      .post('/v1/admin/contracts/jobs/expire-stale')
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.expired).toBeGreaterThanOrEqual(1);

    const after = await runAsSystem('verify', () =>
      prisma.contract.findUnique({ where: { id: contract.id } }),
    );
    expect(after.status).toBe('EXPIRED');
    // The link dies with the offer.
    expect(after.signingTokenHash).toBeNull();
  });
});

describe('listing and filters', () => {
  it('filters by status', async () => {
    const token = await login(sales.email);
    await draftAndSend(token);

    const res = await request(app)
      .get('/v1/admin/contracts?status=SENT')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.every((c) => c.status === 'SENT')).toBe(true);
  });

  it('searches by contract number', async () => {
    const token = await login(sales.email);
    const { contract } = await draftAndSend(token);

    const res = await request(app)
      .get(`/v1/admin/contracts?q=${contract.number}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.data.some((c) => c.number === contract.number)).toBe(true);
  });
});
