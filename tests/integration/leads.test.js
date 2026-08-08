import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 3, module 3.11 — the lead pipeline end to end.
 *
 * The pipeline is the entry point of the business, and its public capture
 * endpoint is the only unauthenticated write in the platform, so these cover
 * both the happy path and what happens when it is abused.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let sales;
let support;
let finance;
let plan;
const createdLeadIds = [];
const createdTenantIds = [];

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

/** Create a lead directly, at a chosen stage, without walking the whole board. */
async function seedLead(overrides = {}) {
  const lead = await runAsSystem('test fixture', () =>
    prisma.lead.create({
      data: {
        companyName: overrides.companyName ?? `Fixture Co ${Math.random().toString(36).slice(2, 8)}`,
        contactName: 'Fix Ture',
        email: overrides.email ?? `fixture-${Math.random().toString(36).slice(2, 10)}@test.dev`,
        stage: overrides.stage ?? 'NEW',
        ownerId: overrides.ownerId ?? sales.id,
        ...overrides.data,
      },
    }),
  );
  createdLeadIds.push(lead.id);
  return lead;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('lead test fixtures', async () => {
    sales = await prisma.adminStaff.create({
      data: {
        email: `sales-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sal',
        lastName: 'Es',
        role: 'SALES',
        status: 'ACTIVE',
      },
    });
    support = await prisma.adminStaff.create({
      data: {
        email: `support-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sue',
        lastName: 'Port',
        role: 'SUPPORT_AGENT',
        status: 'ACTIVE',
      },
    });
    finance = await prisma.adminStaff.create({
      data: {
        email: `finance-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Fin',
        lastName: 'Ance',
        role: 'FINANCE_ADMIN',
        status: 'ACTIVE',
      },
    });

    plan = await prisma.plan.create({
      data: { key: `growth-${suffix}`, name: 'Growth (test)', currency: 'INR' },
    });
  });
});

afterAll(async () => {
  await runAsSystem('lead test teardown', async () => {
    await prisma.lead.deleteMany({ where: { id: { in: createdLeadIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    await prisma.plan.deleteMany({ where: { id: plan?.id } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [sales?.id, support?.id, finance?.id].filter(Boolean) } },
    });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
});

// -----------------------------------------------------------------------------

describe('public capture (module 3.04)', () => {
  it('accepts a submission from the marketing site and records attribution', async () => {
    const email = `visitor-${suffix}@prospect.test`;

    const res = await request(app)
      .post('/v1/leads')
      .set('Referer', 'https://google.com/search?q=ai+agent')
      .send({
        companyName: 'Prospect Industries',
        contactName: 'Pia Prospect',
        email,
        message: 'We want an agent for our support inbox.',
        utmSource: 'google',
        utmMedium: 'cpc',
        utmCampaign: 'launch-2026',
        interestedPlanKey: plan.key,
      });

    expect(res.status).toBe(202);

    const lead = await runAsSystem('verify', () => prisma.lead.findFirst({ where: { email } }));
    createdLeadIds.push(lead.id);

    expect(lead).toMatchObject({
      companyName: 'Prospect Industries',
      stage: 'NEW',
      source: 'marketing_site',
      utmSource: 'google',
      utmCampaign: 'launch-2026',
      interestedPlanId: plan.id,
    });
    expect(lead.referrer).toContain('google.com');
  });

  it('emails the Sales team about it (module 3.06)', async () => {
    await request(app)
      .post('/v1/leads')
      .send({
        companyName: 'Notify Co',
        contactName: 'Nina Notify',
        email: `notify-${suffix}@prospect.test`,
      });

    const lead = await runAsSystem('verify', () =>
      prisma.lead.findFirst({ where: { companyName: 'Notify Co' } }),
    );
    createdLeadIds.push(lead.id);

    // The notification is fire-and-forget so the capture is never blocked by it.
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    expect(sentMailbox.some((mail) => mail.subject.includes('Notify Co'))).toBe(true);
  });

  it('silently discards a honeypot submission', async () => {
    const email = `bot-${suffix}@spam.test`;

    const res = await request(app).post('/v1/leads').send({
      companyName: 'Spam Corp',
      contactName: 'Bot',
      email,
      companyFax: 'http://spam.example.com',
    });

    // Same response a human gets — a bot must not learn it was caught.
    expect(res.status).toBe(202);

    const lead = await runAsSystem('verify', () => prisma.lead.findFirst({ where: { email } }));
    expect(lead).toBeNull();
  });

  it('folds a repeat enquiry into the existing lead instead of creating a second', async () => {
    const email = `repeat-${suffix}@prospect.test`;
    const body = { companyName: 'Repeat Co', contactName: 'Rita Repeat', email };

    await request(app).post('/v1/leads').send(body);
    await request(app)
      .post('/v1/leads')
      .send({ ...body, message: 'Following up!' });

    const leads = await runAsSystem('verify', () => prisma.lead.findMany({ where: { email } }));
    createdLeadIds.push(...leads.map((l) => l.id));

    expect(leads).toHaveLength(1);

    const activities = await runAsSystem('verify', () =>
      prisma.leadActivity.findMany({ where: { leadId: leads[0].id } }),
    );
    expect(activities.map((a) => a.type)).toContain('lead.re_enquired');
  });

  it('validates the payload', async () => {
    const res = await request(app).post('/v1/leads').send({ companyName: '', email: 'nope' });
    expect(res.status).toBe(422);
  });

  it('cannot be used to assign an owner or a stage', async () => {
    const email = `escalate-${suffix}@prospect.test`;

    await request(app).post('/v1/leads').send({
      companyName: 'Escalate Co',
      contactName: 'Eve',
      email,
      stage: 'SIGNED',
      ownerId: finance.id,
    });

    const lead = await runAsSystem('verify', () => prisma.lead.findFirst({ where: { email } }));
    createdLeadIds.push(lead.id);

    // Unknown keys are stripped by the schema, so the public form cannot jump
    // the pipeline or hand itself to a particular salesperson.
    expect(lead.stage).toBe('NEW');
    expect(lead.ownerId).toBeNull();
  });
});

describe('access control', () => {
  it('refuses an unauthenticated caller', async () => {
    expect((await request(app).get('/v1/admin/leads')).status).toBe(401);
  });

  it('lets Sales read and write', async () => {
    const token = await login(sales.email);
    expect((await request(app).get('/v1/admin/leads').set('Authorization', `Bearer ${token}`)).status).toBe(
      200,
    );
  });

  it('lets Support read but not write', async () => {
    const token = await login(support.email);
    const lead = await seedLead();

    expect((await request(app).get('/v1/admin/leads').set('Authorization', `Bearer ${token}`)).status).toBe(
      200,
    );

    const write = await request(app)
      .patch(`/v1/admin/leads/${lead.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage: 'CONTACTED' });

    expect(write.status).toBe(403);
  });

  it('refuses Finance entirely — leads are not their area', async () => {
    const token = await login(finance.email);
    expect((await request(app).get('/v1/admin/leads').set('Authorization', `Bearer ${token}`)).status).toBe(
      403,
    );
  });
});

describe('stage transitions (module 3.12)', () => {
  it('walks the pipeline forwards', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    for (const stage of ['CONTACTED', 'CONTRACT_SENT', 'SIGNED']) {
      const res = await request(app)
        .patch(`/v1/admin/leads/${lead.id}/stage`)
        .set('Authorization', `Bearer ${token}`)
        .send({ stage });

      expect(res.status).toBe(200);
      expect(res.body.data.stage).toBe(stage);
    }
  });

  it('refuses a jump that would make the funnel lie', async () => {
    const token = await login(sales.email);
    const lead = await seedLead({ stage: 'NEW' });

    const res = await request(app)
      .patch(`/v1/admin/leads/${lead.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage: 'SIGNED' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expect(res.body.error.details.allowed).toEqual(['CONTACTED', 'LOST']);
  });

  it('will not let a card be dragged to ACTIVATED — only provisioning does that', async () => {
    const token = await login(sales.email);
    const lead = await seedLead({ stage: 'SIGNED' });

    const res = await request(app)
      .patch(`/v1/admin/leads/${lead.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage: 'ACTIVATED' });

    expect(res.status).toBe(422);
  });

  it('requires a reason before marking a lead lost', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    const without = await request(app)
      .patch(`/v1/admin/leads/${lead.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage: 'LOST' });
    expect(without.status).toBe(409);

    const withReason = await request(app)
      .patch(`/v1/admin/leads/${lead.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage: 'LOST', reason: 'Went with a competitor' });
    expect(withReason.status).toBe(200);
    expect(withReason.body.data.lostReason).toBe('Went with a competitor');
  });

  it('records every change on the timeline and in the audit log', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    await request(app)
      .patch(`/v1/admin/leads/${lead.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage: 'CONTACTED' });

    const activity = await runAsSystem('verify', () =>
      prisma.leadActivity.findFirst({
        where: { leadId: lead.id, type: 'lead.stage_changed' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(activity).toMatchObject({ fromStage: 'NEW', toStage: 'CONTACTED', actorId: sales.id });

    const audit = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'lead.stage_changed', entityId: lead.id },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(audit).toMatchObject({ actorId: sales.id, actorEmail: sales.email });
    expect(audit.before).toEqual({ stage: 'NEW' });
    expect(audit.after).toEqual({ stage: 'CONTACTED' });
  });
});

describe('notes and detail (module 3.03)', () => {
  it('adds a note and shows it with its author on the timeline', async () => {
    const token = await login(sales.email);
    const lead = await seedLead();

    await request(app)
      .post(`/v1/admin/leads/${lead.id}/notes`)
      .set('Authorization', `Bearer ${token}`)
      .send({ body: 'Left a voicemail, trying again Thursday.' })
      .expect(201);

    const res = await request(app).get(`/v1/admin/leads/${lead.id}`).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.notes[0].body).toContain('voicemail');
    expect(res.body.data.notes[0].author.email).toBe(sales.email);
    expect(res.body.data.activities.map((a) => a.type)).toContain('lead.note_added');
  });

  it('404s for a lead that does not exist', async () => {
    const token = await login(sales.email);
    const res = await request(app)
      .get(`/v1/admin/leads/${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  });
});

describe('search and filters (module 3.08)', () => {
  it('filters by stage', async () => {
    const token = await login(sales.email);
    await seedLead({ stage: 'CONTRACT_SENT', companyName: `Filterable ${suffix}` });

    const res = await request(app)
      .get('/v1/admin/leads?stage=CONTRACT_SENT')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.every((l) => l.stage === 'CONTRACT_SENT')).toBe(true);
  });

  it('searches company, contact and email together', async () => {
    const token = await login(sales.email);
    const marker = `Zebracorp${suffix}`;
    await seedLead({ companyName: marker });

    const res = await request(app)
      .get(`/v1/admin/leads?q=${marker.toLowerCase()}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.data.some((l) => l.companyName === marker)).toBe(true);
  });

  it('finds stalled leads (module 3.10)', async () => {
    const token = await login(sales.email);
    const old = await seedLead({ companyName: `Forgotten ${suffix}` });

    await runAsSystem('age the fixture', () =>
      prisma.lead.update({
        where: { id: old.id },
        data: { updatedAt: new Date(Date.now() - 45 * 86_400_000) },
      }),
    );

    const res = await request(app)
      .get('/v1/admin/leads?stalledDays=30')
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.data.some((l) => l.id === old.id)).toBe(true);
  });

  it('finds overdue follow-ups', async () => {
    const token = await login(sales.email);
    const lead = await seedLead({
      data: { nextFollowUpAt: new Date(Date.now() - 3 * 86_400_000) },
    });

    const res = await request(app)
      .get('/v1/admin/leads?overdue=true')
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.data.some((l) => l.id === lead.id)).toBe(true);
  });

  it('paginates', async () => {
    const token = await login(sales.email);
    const res = await request(app)
      .get('/v1/admin/leads?page=1&pageSize=2')
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.data.length).toBeLessThanOrEqual(2);
    expect(res.body.pagination).toMatchObject({ page: 1, pageSize: 2 });
  });

  it('returns the board grouped by stage', async () => {
    const token = await login(sales.email);
    const res = await request(app).get('/v1/admin/leads/pipeline').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(Object.keys(res.body.columns)).toEqual([
      'NEW',
      'CONTACTED',
      'CONTRACT_SENT',
      'SIGNED',
      'ACTIVATED',
      'LOST',
    ]);
  });
});

describe('CSV export (module 3.09)', () => {
  it('exports a CSV with a header row', async () => {
    const token = await login(sales.email);
    await seedLead({ companyName: `Exportable ${suffix}` });

    const res = await request(app).get('/v1/admin/leads/export').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.text).toContain('Company,Contact,Email');
    expect(res.text).toContain(`Exportable ${suffix}`);
  });

  it('neutralises a formula injected through a form field', async () => {
    const token = await login(sales.email);
    // A visitor can type anything into "company name"; Excel would execute a
    // leading `=` as a formula for whoever opens the export.
    await seedLead({ companyName: '=HYPERLINK("http://evil.test","click")' });

    const res = await request(app).get('/v1/admin/leads/export').set('Authorization', `Bearer ${token}`);

    expect(res.text).not.toMatch(/(^|,)"?=HYPERLINK/m);
    expect(res.text).toContain("'=HYPERLINK");
  });

  it('quotes a value containing a comma instead of splitting the row', async () => {
    const token = await login(sales.email);
    await seedLead({ companyName: `Comma, Inc ${suffix}` });

    const res = await request(app).get('/v1/admin/leads/export').set('Authorization', `Bearer ${token}`);

    expect(res.text).toContain(`"Comma, Inc ${suffix}"`);
  });
});

describe('conversion to a tenant (module 3.07)', () => {
  it('creates a PENDING tenant from a signed lead', async () => {
    const token = await login(sales.email);
    const lead = await seedLead({ stage: 'SIGNED', companyName: `Convertible ${suffix}` });

    const res = await request(app)
      .post(`/v1/admin/leads/${lead.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(201);
    createdTenantIds.push(res.body.data.id);

    // PENDING, not ACTIVE: activation is an explicit Phase 6 action that also
    // assigns a plan and provisions credentials.
    expect(res.body.data.status).toBe('PENDING');
    expect(res.body.data.slug).toMatch(/^convertible-/);
    expect(res.body.data.accountManagerId).toBe(sales.id);
  });

  it('refuses to convert a lead that has not signed', async () => {
    const token = await login(sales.email);
    const lead = await seedLead({ stage: 'CONTACTED' });

    const res = await request(app)
      .post(`/v1/admin/leads/${lead.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('refuses to convert the same lead twice', async () => {
    const token = await login(sales.email);
    const lead = await seedLead({ stage: 'SIGNED', companyName: `Double ${suffix}` });

    const first = await request(app)
      .post(`/v1/admin/leads/${lead.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    createdTenantIds.push(first.body.data.id);

    const second = await request(app)
      .post(`/v1/admin/leads/${lead.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('CONFLICT');
  });

  it('resolves a slug collision rather than failing on the unique index', async () => {
    const token = await login(sales.email);
    const name = `Twinco ${suffix}`;

    const a = await seedLead({ stage: 'SIGNED', companyName: name });
    const b = await seedLead({ stage: 'SIGNED', companyName: name });

    const first = await request(app)
      .post(`/v1/admin/leads/${a.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    const second = await request(app)
      .post(`/v1/admin/leads/${b.id}/convert`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    createdTenantIds.push(first.body.data.id, second.body.data.id);

    expect(second.body.data.slug).not.toBe(first.body.data.slug);
  });
});
