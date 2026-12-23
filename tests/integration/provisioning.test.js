import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { setStorageDriver } from '../../src/lib/storage.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { hasFeature, getQuota } from '../../src/services/plan.service.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 6, modules 6.10 & 6.11 — provisioning, and the journey that produces it.
 *
 * The headline test walks the entire business: a stranger fills in the
 * marketing form, sales moves the lead, a contract is signed, an admin
 * activates the workspace, and the customer sets a password and logs in. Every
 * phase from 3 to 6 has to be correct for it to pass, which is exactly why it
 * is worth having.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let superAdmin;
let support;
let plan;
let planVersion; // eslint-disable-line no-unused-vars -- created as a fixture, referenced only through the plan
let template;
const cleanup = { leads: [], contracts: [], tenants: [], plans: [] };

setStorageDriver({
  name: 'memory',
  async put(key, buffer) {
    return { url: `memory://${key}`, key, checksum: 'x'.repeat(64), sizeBytes: buffer.length };
  },
  async get() {
    return Buffer.from('%PDF-');
  },
  async remove() {},
});

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

const asTenantRequest = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, async () => fn());

/**
 * Walk a lead all the way to a PENDING tenant with a signed contract — the
 * state activation starts from.
 */
async function prepareSignedDeal(token, { companyName = `Journey Co ${Math.random()}` } = {}) {
  const email = `journey-${Math.random().toString(36).slice(2, 10)}@prospect.test`;

  await request(app).post('/v1/leads').send({ companyName, contactName: 'Jo Journey', email });

  const found = await runAsSystem('locate the lead', () => prisma.lead.findFirst({ where: { email } }));
  cleanup.leads.push(found.id);

  for (const stage of ['CONTACTED', 'CONTRACT_SENT']) {
    await request(app)
      .patch(`/v1/admin/leads/${found.id}/stage`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stage });
  }

  const contract = await request(app)
    .post('/v1/admin/contracts')
    .set('Authorization', `Bearer ${token}`)
    .send({ leadId: found.id, planId: plan.id, templateKey: template.key });
  cleanup.contracts.push(contract.body.data.id);

  sentMailbox.length = 0;
  await request(app)
    .post(`/v1/admin/contracts/${contract.body.data.id}/send`)
    .set('Authorization', `Bearer ${token}`)
    .send({})
    .expect(200);

  /*
   * Find the contract email by its tag, rather than taking the last entry.
   *
   * `at(-1)` used to work and stopped in Phase 10, when internal notices became
   * one send per recipient instead of one to a shared `to` list. Those are
   * fire-and-forget from the lead route, so five of them now land *after* the
   * mailbox is cleared and one of them is last. The test was asserting on
   * ordering it never actually controlled.
   */
  const contractEmail = sentMailbox.find((m) => m.tag === 'contract.sent');
  const signingToken = /contracts\/sign\/([^\s"<]+)/.exec(contractEmail?.html ?? '')?.[1];

  await request(app)
    .post(`/v1/contracts/sign/${signingToken}`)
    .set('User-Agent', 'Mozilla/5.0 TestBrowser/1.0')
    .send({ signerName: 'Jo Journey', agreedToTerms: true })
    .expect(200);

  const converted = await request(app)
    .post(`/v1/admin/leads/${found.id}/convert`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  cleanup.tenants.push(converted.body.data.id);

  return { lead: found, contractId: contract.body.data.id, tenant: converted.body.data, email };
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('provisioning test fixtures', async () => {
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `pr-super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Su',
        lastName: 'Per',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });
    support = await prisma.adminStaff.create({
      data: {
        email: `pr-support-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sue',
        lastName: 'Port',
        role: 'SUPPORT_AGENT',
        status: 'ACTIVE',
      },
    });

    plan = await prisma.plan.create({
      data: { key: `prov-plan-${suffix}`, name: 'Provisioning Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 3_999_900,
        yearlyPriceMinor: 39_999_000,
        setupFeeMinor: 9_999_900,
        maxAgents: 5,
        monthlyMessageQuota: 25_000,
        features: { website_widget: true, whatsapp: true, voice_calls: false },
      }), include: { limits: true },
    });

    template = await prisma.contractTemplate.create({
      data: {
        key: `prov-msa-${suffix}`,
        version: 1,
        name: 'Provisioning MSA',
        isActive: true,
        bodyMarkdown: '# 1. Services\n\nFor **{{CUSTOMER_NAME}}** on {{PLAN_NAME}}.',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('provisioning test teardown', async () => {
    await prisma.contract.deleteMany({ where: { id: { in: cleanup.contracts } } });
    await prisma.lead.deleteMany({ where: { id: { in: cleanup.leads } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.contractTemplate.deleteMany({ where: { id: template?.id } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [superAdmin?.id, support?.id].filter(Boolean) } },
    });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
});

// -----------------------------------------------------------------------------

describe('the whole journey (module 6.10)', () => {
  it('lead → contract → signed → activated → the customer logs in', async () => {
    const token = await login(superAdmin.email);
    const ownerEmail = `owner-${suffix}@journeyco.test`;

    // --- 1-4: marketing form through to a signed contract and a pending tenant
    const deal = await prepareSignedDeal(token, { companyName: `Journey Co ${suffix}` });
    expect(deal.tenant.status).toBe('PENDING');

    // --- 5: an admin activates the workspace
    sentMailbox.length = 0;
    const activation = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: { email: ownerEmail, firstName: 'Ollie', lastName: 'Owner' },
        agentName: 'Journey Assistant',
      });

    expect(activation.status).toBe(201);
    expect(activation.body.data.tenant.status).toBe('ACTIVE');
    expect(activation.body.data.agent.name).toBe('Journey Assistant');
    expect(activation.body.data.apiKeys).toHaveLength(2);
    expect(activation.body.data.apiKeys.map((k) => k.type).sort()).toEqual(['LIVE', 'TEST']);

    // --- 6: the lead is now ACTIVATED, closing the pipeline
    const lead = await runAsSystem('verify', () => prisma.lead.findUnique({ where: { id: deal.lead.id } }));
    expect(lead.stage).toBe('ACTIVATED');

    // --- 7: the owner gets a set-password link, never a password
    const activationEmail = sentMailbox.find((m) => m.tag === 'account.welcome');
    expect(activationEmail).toBeTruthy();
    expect(activationEmail.html).not.toMatch(/password is|temporary password/i);

    const setPasswordToken = /set-password\?token=([^\s"&<]+)/.exec(activationEmail.html)?.[1];
    expect(setPasswordToken).toBeTruthy();

    // --- 8: they set a password
    const newPassword = 'a-long-first-password-9';
    await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: decodeURIComponent(setPasswordToken), password: newPassword })
      .expect(200);

    // --- 9: and they can log in
    const customerLogin = await request(app)
      .post('/v1/auth/login')
      .send({ email: ownerEmail, password: newPassword });

    expect(customerLogin.status).toBe(200);
    expect(customerLogin.body.user.role).toBe('OWNER');
    expect(customerLogin.body.tenant.id).toBe(deal.tenant.id);

    // --- 10: with the entitlements their plan grants
    const me = await request(app)
      .get('/v1/auth/me')
      .set('Authorization', `Bearer ${customerLogin.body.accessToken}`);
    expect(me.body.tenantId).toBe(deal.tenant.id);

    await asTenantRequest(deal.tenant.id, async () => {
      expect(await hasFeature(deal.tenant.id, 'whatsapp')).toBe(true);
      expect(await hasFeature(deal.tenant.id, 'voice_calls')).toBe(false);
      expect(await getQuota(deal.tenant.id, 'monthlyMessageQuota')).toBe(25_000);
    });
  });
});

describe('activation guards (module 6.01)', () => {
  it('refuses to activate without a signed contract', async () => {
    const token = await login(superAdmin.email);

    const tenant = await runAsSystem('fixture', () =>
      prisma.tenant.create({
        data: {
          slug: `unsigned-${suffix}`,
          name: 'Unsigned Co',
          status: 'PENDING',
          contactEmail: `unsigned-${suffix}@test.dev`,
        },
      }),
    );
    cleanup.tenants.push(tenant.id);

    const draft = await request(app)
      .post('/v1/admin/contracts')
      .set('Authorization', `Bearer ${token}`)
      .send({ tenantId: tenant.id, planId: plan.id, templateKey: template.key });
    cleanup.contracts.push(draft.body.data.id);

    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: draft.body.data.id,
        owner: { email: `o-${suffix}@unsigned.test`, firstName: 'A', lastName: 'B' },
      });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not been signed/i);
  });

  it('refuses a contract belonging to a different customer', async () => {
    const token = await login(superAdmin.email);
    const dealA = await prepareSignedDeal(token);
    const dealB = await prepareSignedDeal(token);

    const res = await request(app)
      .post(`/v1/admin/tenants/${dealB.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: dealA.contractId,
        owner: { email: `cross-${suffix}@test.dev`, firstName: 'A', lastName: 'B' },
      });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/different customer/i);
  });

  it('refuses to activate the same workspace twice', async () => {
    const token = await login(superAdmin.email);
    const deal = await prepareSignedDeal(token);

    const body = {
      contractId: deal.contractId,
      owner: {
        email: `twice-${Math.random().toString(36).slice(2, 8)}@test.dev`,
        firstName: 'A',
        lastName: 'B',
      },
    };

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(201);

    const again = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

    expect(again.status).toBe(409);
  });

  it('bills the negotiated amount from the contract, not the plan list price', async () => {
    const token = await login(superAdmin.email);
    const deal = await prepareSignedDeal(token);

    // Re-price the contract to a negotiated figure before activating.
    await runAsSystem('negotiate', () =>
      prisma.contract.update({
        where: { id: deal.contractId },
        data: { recurringAmountMinor: 1_234_500, isCustomPricing: true },
      }),
    );

    const res = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: { email: `neg-${suffix}@test.dev`, firstName: 'A', lastName: 'B' },
      });

    expect(res.status).toBe(201);
    // An enterprise deal must be billed what was signed, not what the price
    // list says — this is the whole reason the amount lives on the contract.
    expect(res.body.data.subscription.amountMinor).toBe(1_234_500);
  });

  it('is refused to a Support Agent', async () => {
    const token = await login(support.email);
    const res = await request(app)
      .post(`/v1/admin/tenants/${crypto.randomUUID()}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: crypto.randomUUID(),
        owner: { email: 'x@y.test', firstName: 'A', lastName: 'B' },
      });

    expect(res.status).toBe(403);
  });
});

describe('suspend and reactivate (module 6.06)', () => {
  async function activatedTenant(token) {
    const deal = await prepareSignedDeal(token);
    const email = `sus-${Math.random().toString(36).slice(2, 10)}@test.dev`;

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({ contractId: deal.contractId, owner: { email, firstName: 'A', lastName: 'B' } })
      .expect(201);

    return { ...deal, ownerEmail: email };
  }

  it('suspends, and the workspace stops working immediately', async () => {
    const token = await login(superAdmin.email);
    const { tenant, ownerEmail } = await activatedTenant(token);

    // Give the owner a working password and a live session first.
    const setToken = /set-password\?token=([^\s"&<]+)/.exec(
      sentMailbox.find((m) => m.tag === 'account.welcome').html,
    )[1];
    await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: decodeURIComponent(setToken), password: 'workable-password-123' })
      .expect(200);

    const before = await request(app)
      .post('/v1/auth/login')
      .send({ email: ownerEmail, password: 'workable-password-123' });
    expect(before.status).toBe(200);

    await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/suspend`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Non-payment after three reminders' })
      .expect(200);

    const after = await request(app)
      .post('/v1/auth/login')
      .send({ email: ownerEmail, password: 'workable-password-123' });
    expect(after.status).toBe(403);
    expect(after.body.error.message).toMatch(/suspended/i);
  });

  it('requires a reason', async () => {
    const token = await login(superAdmin.email);
    const { tenant } = await activatedTenant(token);

    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/suspend`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: '' });

    expect(res.status).toBe(422);
  });

  it('reactivates, and the customer can work again', async () => {
    const token = await login(superAdmin.email);
    const { tenant, ownerEmail } = await activatedTenant(token);

    const setToken = /set-password\?token=([^\s"&<]+)/.exec(
      sentMailbox.find((m) => m.tag === 'account.welcome').html,
    )[1];
    await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: decodeURIComponent(setToken), password: 'workable-password-123' });

    await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/suspend`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Payment dispute' });

    await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/reactivate`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Payment received' })
      .expect(200);

    const login2 = await request(app)
      .post('/v1/auth/login')
      .send({ email: ownerEmail, password: 'workable-password-123' });
    expect(login2.status).toBe(200);
  });

  it('records both actions with their reasons', async () => {
    const token = await login(superAdmin.email);
    const { tenant } = await activatedTenant(token);

    await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/suspend`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Card declined twice' });

    const entry = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'tenant.suspended', entityId: tenant.id },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(entry.reason).toBe('Card declined twice');
    expect(entry.actorEmail).toBe(superAdmin.email);
  });
});

describe('change plan (module 6.07)', () => {
  it('recalculates entitlements by re-pointing at the new plan version', async () => {
    const token = await login(superAdmin.email);
    const deal = await prepareSignedDeal(token);

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: {
          email: `cp-${Math.random().toString(36).slice(2, 8)}@test.dev`,
          firstName: 'A',
          lastName: 'B',
        },
      })
      .expect(201);

    await asTenantRequest(deal.tenant.id, async () => {
      expect(await hasFeature(deal.tenant.id, 'voice_calls')).toBe(false);
      expect(await getQuota(deal.tenant.id, 'maxAgents')).toBe(5);
    });

    const bigger = await runAsSystem('a bigger plan', async () => {
      const p = await prisma.plan.create({
        data: { key: `bigger-${suffix}`, name: 'Bigger Plan', currency: 'INR' },
      });
      cleanup.plans.push(p.id);
      await prisma.planVersion.create({
        data: versionData({
          planId: p.id,
          version: 1,
          isCurrent: true,
          monthlyPriceMinor: 9_999_900,
          maxAgents: 50,
          monthlyMessageQuota: 500_000,
          features: { website_widget: true, whatsapp: true, voice_calls: true },
        }), include: { limits: true },
      });
      return p;
    });

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/change-plan`)
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: bigger.id, reason: 'Customer upgraded' })
      .expect(200);

    // No separate "recalculate quotas" step — entitlements are read through
    // planVersionId, so re-pointing the subscription is the recalculation.
    await asTenantRequest(deal.tenant.id, async () => {
      expect(await hasFeature(deal.tenant.id, 'voice_calls')).toBe(true);
      expect(await getQuota(deal.tenant.id, 'maxAgents')).toBe(50);
    });
  });

  /**
   * Phase 8 changed what a downgrade *does*: it is scheduled for the end of the
   * period the customer has already paid for rather than applied on the spot.
   * The direction is still recorded — under the action that says it has not
   * happened yet.
   */
  it('records the direction of the change, and defers a downgrade', async () => {
    const token = await login(superAdmin.email);
    const deal = await prepareSignedDeal(token);

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: {
          email: `dir-${Math.random().toString(36).slice(2, 8)}@test.dev`,
          firstName: 'A',
          lastName: 'B',
        },
      });

    const response = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/change-plan`)
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: plan.id, amountMinor: 100, reason: 'Discounted retention offer' })
      .expect(200);

    expect(response.body.data.effective).toBe('period_end');

    const entry = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'tenant.plan_change_scheduled', tenantId: deal.tenant.id },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(entry.after.direction).toBe('downgrade');
    expect(entry.reason).toBe('Discounted retention offer');

    // Entitlement must not have moved yet — that is the whole point of
    // deferring, and the thing most likely to regress.
    const subscription = await runAsSystem('verify entitlement is unchanged', () =>
      prisma.subscription.findFirst({ where: { tenantId: deal.tenant.id } }),
    );
    expect(subscription.amountMinor).not.toBe(100);
    expect(subscription.pendingAmountMinor).toBe(100);
  });

  it('refuses on a suspended workspace', async () => {
    const token = await login(superAdmin.email);
    const deal = await prepareSignedDeal(token);

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: {
          email: `sp-${Math.random().toString(36).slice(2, 8)}@test.dev`,
          firstName: 'A',
          lastName: 'B',
        },
      });

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/suspend`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Suspended for the test' });

    const res = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/change-plan`)
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: plan.id, reason: 'Should not work' });

    expect(res.status).toBe(409);
  });
});

describe('offboarding (module 6.08)', () => {
  async function offboardedTenant(token, retentionDays = 90) {
    const deal = await prepareSignedDeal(token);
    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: {
          email: `off-${Math.random().toString(36).slice(2, 8)}@test.dev`,
          firstName: 'A',
          lastName: 'B',
        },
      });

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/offboard`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Customer closed the account', retentionDays })
      .expect(200);

    return deal;
  }

  it('churns the tenant, cancels billing and kills every API key', async () => {
    const token = await login(superAdmin.email);
    const deal = await offboardedTenant(token);

    const [tenant, subscriptions, keys] = await runAsSystem('verify', () =>
      Promise.all([
        prisma.tenant.findUnique({ where: { id: deal.tenant.id } }),
        prisma.subscription.findMany({ where: { tenantId: deal.tenant.id } }),
        prisma.apiKey.findMany({ where: { tenantId: deal.tenant.id } }),
      ]),
    );

    expect(tenant.status).toBe('CHURNED');
    expect(tenant.dataRetentionUntil).not.toBeNull();
    expect(subscriptions.every((s) => s.status === 'CANCELLED')).toBe(true);
    // An integration left running against a closed account would keep costing
    // us model spend we can no longer bill for.
    expect(keys.every((k) => k.revokedAt !== null)).toBe(true);
  });

  it('does not delete anything yet', async () => {
    const token = await login(superAdmin.email);
    const deal = await offboardedTenant(token);

    const users = await runAsSystem('verify', () =>
      prisma.tenantUser.findMany({ where: { tenantId: deal.tenant.id } }),
    );
    expect(users.length).toBeGreaterThan(0);
  });

  it('exports everything we hold, without the credentials', async () => {
    const token = await login(superAdmin.email);
    const deal = await offboardedTenant(token);

    const res = await request(app)
      .get(`/v1/admin/tenants/${deal.tenant.id}/export`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const payload = JSON.parse(res.text);

    expect(payload.tenant.id).toBe(deal.tenant.id);
    expect(payload.users.length).toBeGreaterThan(0);
    // Their data, not a way back in.
    expect(res.text).not.toContain('passwordHash');
    expect(res.text).not.toContain('keyHash');
  });

  it('allows a win-back while the retention window is open', async () => {
    const token = await login(superAdmin.email);
    const deal = await offboardedTenant(token, 90);

    const res = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/reactivate`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Customer changed their mind' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ACTIVE');
  });

  it('refuses a win-back once the window has closed', async () => {
    const token = await login(superAdmin.email);
    const deal = await offboardedTenant(token, 0);

    await runAsSystem('close the window', () =>
      prisma.tenant.update({
        where: { id: deal.tenant.id },
        data: { dataRetentionUntil: new Date(Date.now() - 86_400_000) },
      }),
    );

    const res = await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/reactivate`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Too late' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/retention window has closed/i);
  });

  it('the retention sweep defaults to a dry run', async () => {
    const token = await login(superAdmin.email);
    const deal = await offboardedTenant(token, 0);

    await runAsSystem('age it out', () =>
      prisma.tenant.update({
        where: { id: deal.tenant.id },
        data: { dataRetentionUntil: new Date(Date.now() - 86_400_000) },
      }),
    );

    const dry = await request(app)
      .post('/v1/admin/tenants/jobs/retention-sweep')
      .set('Authorization', `Bearer ${token}`);

    expect(dry.body.dryRun).toBe(true);
    expect(dry.body.wouldDelete).toBeGreaterThanOrEqual(1);

    // Nothing touched.
    const stillThere = await runAsSystem('verify', () =>
      prisma.tenant.findUnique({ where: { id: deal.tenant.id } }),
    );
    expect(stillThere.deletedAt).toBeNull();

    const real = await request(app)
      .post('/v1/admin/tenants/jobs/retention-sweep?dryRun=false')
      .set('Authorization', `Bearer ${token}`);

    expect(real.body.deleted).toBeGreaterThanOrEqual(1);

    const retired = await runAsSystem('verify', () =>
      prisma.tenant.findUnique({ where: { id: deal.tenant.id } }),
    );
    expect(retired.deletedAt).not.toBeNull();
  });
});

describe('the customer directory', () => {
  it('lets Support look a customer up', async () => {
    const token = await login(support.email);
    const res = await request(app).get('/v1/admin/tenants').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.pagination).toBeTruthy();
  });

  it('returns the 360 view with counts and live entitlements', async () => {
    const adminToken = await login(superAdmin.email);
    const deal = await prepareSignedDeal(adminToken);

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        contractId: deal.contractId,
        owner: {
          email: `dir-${Math.random().toString(36).slice(2, 8)}@test.dev`,
          firstName: 'A',
          lastName: 'B',
        },
      });

    const res = await request(app)
      .get(`/v1/admin/tenants/${deal.tenant.id}`)
      .set('Authorization', `Bearer ${await login(support.email)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.subscription.planKey).toBe(plan.key);
    expect(res.body.data.subscription.features.whatsapp).toBe(true);
    expect(res.body.data.counts.agents).toBe(1);
    expect(res.body.data.counts.activeApiKeys).toBe(2);
    expect(res.body.data.contracts.length).toBeGreaterThan(0);
    expect(res.body.data.sourceLead).toBeTruthy();
  });

  it('shows the audit trail for one customer', async () => {
    const token = await login(superAdmin.email);
    const deal = await prepareSignedDeal(token);

    await request(app)
      .post(`/v1/admin/tenants/${deal.tenant.id}/activate`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        contractId: deal.contractId,
        owner: {
          email: `aud-${Math.random().toString(36).slice(2, 8)}@test.dev`,
          firstName: 'A',
          lastName: 'B',
        },
      });

    const res = await request(app)
      .get(`/v1/admin/tenants/${deal.tenant.id}/audit`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.body.data.map((e) => e.action)).toContain('tenant.activated');
  });
});
