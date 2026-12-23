import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { runRecurringBilling } from '../../src/services/billing.service.js';
import { forgetEntitlements, resolveEntitlements } from '../../src/services/entitlement.service.js';
import { createPlan } from '../../src/services/plan.service.js';
import { purgePendingSignups } from '../../src/services/signup.service.js';

/**
 * Phase 48.7 — sign-up on the website: Free plan, email code, nothing revealed
 * about who is already a customer, and a free month that rolls without invoices.
 */
const app = createApp();
const suffix = String(Date.now()).slice(-9);
const cleanup = { plans: [], tenants: [] };
const email = (name) => `${name}-${suffix}@example-co.test`;

const codeFor = (address) => {
  const mail = [...sentMailbox].reverse().find((m) => m.to === address && /security code/i.test(m.subject));
  return />(\d{6})</.exec(mail?.html ?? '')?.[1] ?? null;
};
const form = (overrides = {}) => ({
  firstName: 'Priya',
  lastName: 'Shah',
  company: `Shah Traders ${suffix}`,
  email: email('priya'),
  password: 'correct-horse-battery',
  acceptTerms: true,
  ...overrides,
});

beforeAll(async () => {
  // The Free plan sign-up uses. Removed afterwards: other suites expect none.
  const existing = await runAsSystem('free plan?', () => prisma.plan.findUnique({ where: { key: 'free' } }));
  if (!existing) {
    const plan = await createPlan({
      key: 'free',
      name: 'Free',
      currency: 'INR',
      isPublic: true,
      isActive: true,
      sortOrder: 0,
      pricing: { monthlyPriceMinor: 0, yearlyPriceMinor: 0 },
      limits: [{ key: 'ai_agents', value: 1 }, { key: 'bots', value: 1 }],
    });
    cleanup.plans.push(plan.id);
  }
});

beforeEach(() => {
  sentMailbox.length = 0;
});

afterAll(async () => {
  await runAsSystem('signup teardown', async () => {
    const tenants = await prisma.tenant.findMany({ where: { contactEmail: { endsWith: `-${suffix}@example-co.test` } }, select: { id: true } });
    await prisma.tenant.deleteMany({ where: { id: { in: [...tenants.map((tenant) => tenant.id), ...cleanup.tenants] } } });
    await prisma.pendingSignup.deleteMany({ where: { email: { endsWith: `-${suffix}@example-co.test` } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
  forgetEntitlements();
}, 60_000);

describe('signing up', () => {
  it('emails a code, then creates the workspace on Free and signs the owner in', async () => {
    const started = await request(app).post('/v1/auth/signup').send(form());
    expect(started.status).toBe(202);
    expect(started.body.data.sentTo).toMatch(/^p.*@example-co\.test$/);
    const code = codeFor(email('priya'));
    expect(code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(started.body)).not.toContain(code);

    const wrong = await request(app).post('/v1/auth/signup/verify').send({ signupId: started.body.data.signupId, code: code === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(422);

    const done = await request(app).post('/v1/auth/signup/verify').send({ signupId: started.body.data.signupId, code });
    expect(done.status).toBe(201);
    expect(done.body.accessToken).toBeTruthy();
    expect(done.headers['set-cookie']?.join(';')).toMatch(/refresh/i);
    expect(done.body.user).toMatchObject({ email: email('priya'), role: 'OWNER' });

    const tenant = await runAsSystem('read tenant', () =>
      prisma.tenant.findUnique({
        where: { id: done.body.tenant.id },
        include: { subscriptions: { include: { plan: true } }, agents: true, apiKeys: true },
      }),
    );
    expect(tenant).toMatchObject({ status: 'ACTIVE', signupSource: 'self_serve', contactEmail: email('priya') });
    expect(tenant.subscriptions).toHaveLength(1);
    expect(tenant.subscriptions[0]).toMatchObject({ status: 'ACTIVE', amountMinor: 0, plan: { key: 'free' } });
    expect(tenant.agents.filter((agent) => agent.isDefault)).toHaveLength(1);
    expect(tenant.apiKeys).toHaveLength(2);
    expect((await resolveEntitlements(tenant.id)).plan.key).toBe('free');

    // The welcome email went out; the code cannot be used twice.
    expect(sentMailbox.some((mail) => mail.to === email('priya') && /Welcome/.test(mail.subject))).toBe(true);
    const again = await request(app).post('/v1/auth/signup/verify').send({ signupId: started.body.data.signupId, code });
    expect(again.status).toBe(410);

    // Signed in for real: the workspace answers.
    const me = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${done.body.accessToken}`);
    expect(me.status).toBe(200);
  });

  it('answers the same for an address that already has a workspace, and says so only in its inbox', async () => {
    const started = await request(app).post('/v1/auth/signup').send(form({ company: 'Another' }));
    expect(started.status).toBe(202);
    expect(Object.keys(started.body.data).sort()).toEqual(['expiresInSeconds', 'sentTo', 'signupId']);
    expect(codeFor(email('priya'))).toBeNull();
    expect(sentMailbox.some((mail) => mail.to === email('priya') && /already have an account/i.test(mail.subject))).toBe(true);

    // No code works for it.
    const guess = await request(app).post('/v1/auth/signup/verify').send({ signupId: started.body.data.signupId, code: '123456' });
    expect(guess.status).toBe(422);
  });

  it('refuses temporary inboxes, weak passwords and missing consent', async () => {
    const throwaway = await request(app).post('/v1/auth/signup').send(form({ email: `x-${suffix}@mailinator.com` }));
    expect(throwaway.status).toBe(422);
    expect(throwaway.body.error.message).toMatch(/work email/i);

    const weak = await request(app).post('/v1/auth/signup').send(form({ email: email('weak'), password: 'short' }));
    expect(weak.status).toBe(422);
    const noTerms = await request(app).post('/v1/auth/signup').send(form({ email: email('terms'), acceptTerms: false }));
    expect(noTerms.status).toBe(422);
  });

  it('forgets sign-ups never finished, after a day', async () => {
    await request(app).post('/v1/auth/signup').send(form({ email: email('later') }));
    const { purged } = await purgePendingSignups({ now: new Date(Date.now() + 25 * 3_600_000) });
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(await runAsSystem('left', () => prisma.pendingSignup.count({ where: { email: email('later') } }))).toBe(0);
  });
});

describe('the free month', () => {
  it('rolls forward without an invoice', async () => {
    const tenant = await runAsSystem('signed-up tenant', () =>
      prisma.tenant.findFirst({ where: { contactEmail: email('priya') }, include: { subscriptions: true } }),
    );
    const subscription = tenant.subscriptions[0];
    const later = new Date(subscription.currentPeriodEnd.getTime() + 60_000);

    await runRecurringBilling({ now: later });

    const after = await runAsSystem('read subscription', () => prisma.subscription.findUnique({ where: { id: subscription.id } }));
    expect(after.currentPeriodStart.getTime()).toBe(subscription.currentPeriodEnd.getTime());
    expect(after.currentPeriodEnd.getTime()).toBeGreaterThan(subscription.currentPeriodEnd.getTime());
    expect(await runAsSystem('invoices', () => prisma.invoice.count({ where: { tenantId: tenant.id } }))).toBe(0);
  });
});
