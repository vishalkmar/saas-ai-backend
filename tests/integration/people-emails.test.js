import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EMAIL_TEMPLATES } from '../../src/config/email-templates.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { extractVariables } from '../../src/lib/email-template.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 40.9 — telling people what happened to them, and telling the right
 * people about the business.
 *
 * 1. Whatever is done to somebody's account reaches them: created, role or
 *    permissions changed, turned off, password or two-step reset, password
 *    changed by themselves. By email and, where they can still sign in, in
 *    the bell menu. Never with a password in it.
 * 2. A lead given to somebody reaches them, unless they took it themselves.
 * 3. Business events go to the people whose permissions open them: a new lead
 *    to people who can see leads, its email to people who work leads, once.
 * 4. The same for a workspace: added, role changed, removed.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');
const { syncTenantCatalogue } = await import('../../src/services/tenant-access.service.js');
const { emitEvent } = await import('../../src/services/notification.service.js');
const { captureLead } = await import('../../src/services/lead.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const NEW_PASSWORD = 'a-much-better-passphrase-2026';
const tokens = {};
const staff = {};
const people = {};
const made = { staff: [], tenants: [], plans: [], leads: [] };

const email = (who) => `pe-${who}-${suffix}@test.dev`;
const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    put: (path) => auth(request(app).put(path)),
    patch: (path) => auth(request(app).patch(path)),
    delete: (path) => auth(request(app).delete(path)),
  };
};
const mails = (to, templateKey) =>
  runAsSystem('read the email log', () =>
    prisma.emailLog.findMany({ where: { toEmail: to, ...(templateKey ? { templateKey } : {}) } }),
  );
const bell = (where) => runAsSystem('read notifications', () => prisma.notification.findMany({ where }));

beforeAll(async () => {
  await syncAdminCatalogue();
  await syncTenantCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('people email fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['seller', 'SALES'],
      ['support', 'SUPPORT_AGENT'],
      ['finance', 'FINANCE_ADMIN'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
      made.staff.push(staff[who].id);
    }
    const plan = await prisma.plan.create({
      data: { key: `pe-plan-${suffix}`, name: 'PE Plan', currency: 'INR' },
    });
    made.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: versionData({ planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000, maxTeamMembers: 20 }), include: { limits: true },
    });
    const tenant = await prisma.tenant.create({
      data: { slug: `pe-${suffix}`, name: 'Email Co', status: 'ACTIVE', contactEmail: email('co') },
    });
    made.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });
    people.owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: email('owner'),
        passwordHash,
        firstName: 'Owner',
        lastName: 'Test',
        status: 'ACTIVE',
        role: 'OWNER',
      },
    });
  });
  for (const who of ['root', 'seller']) {
    const res = await request(app)
      .post('/v1/auth/admin/login')
      .send({ login: email(who), password: PASSWORD });
    tokens[who] = res.body.accessToken;
  }
  const owner = await request(app)
    .post('/v1/auth/login')
    .send({ email: email('owner'), password: PASSWORD });
  tokens.owner = owner.body.accessToken;
}, 60_000);

afterAll(async () => {
  await runAsSystem('people email teardown', async () => {
    const addresses = { contains: `-${suffix}@test.dev` };
    await prisma.emailLog.deleteMany({ where: { toEmail: addresses } });
    await prisma.lead.deleteMany({ where: { id: { in: made.leads } } });
    await prisma.session.deleteMany({ where: { adminStaffId: { in: made.staff } } });
    await prisma.adminStaff.deleteMany({ where: { email: addresses } });
    await prisma.tenant.deleteMany({ where: { id: { in: made.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: made.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: made.plans } } });
  });
});

describe('never a password in an email', () => {
  it('none of the account emails can even carry one', () => {
    for (const key of [
      'staff.account_created',
      'member.account_created',
      'account.password_reset_by_admin',
    ]) {
      const variables = extractVariables(EMAIL_TEMPLATES[key].body);
      expect(
        variables.filter((name) => /password/i.test(name)),
        key,
      ).toEqual([]);
    }
  });
});

describe('a member of staff hears what was done to their account', () => {
  it('when it is created with a Login ID', async () => {
    const res = await as('root')
      .post('/v1/admin/console/staff')
      .send({
        firstName: 'New',
        lastName: `Hire${suffix}`,
        email: email('hire'),
        roles: ['sales'],
        setup: 'password',
      });
    expect(res.status).toBe(201);
    staff.hire = res.body.data;
    expect(await mails(email('hire'), 'staff.account_created')).toHaveLength(1);
    expect(await bell({ adminStaffId: staff.hire.id, title: 'Welcome to the admin console' })).toHaveLength(
      1,
    );
  });

  it('when their role changes, and when their own permissions change', async () => {
    expect(
      (
        await as('root')
          .patch(`/v1/admin/console/staff/${staff.hire.id}`)
          .send({ roles: ['support_agent'] })
      ).status,
    ).toBe(200);
    expect(
      (
        await as('root')
          .put(`/v1/admin/console/staff/${staff.hire.id}/permissions`)
          .send({ allow: ['usage:read'], deny: [] })
      ).status,
    ).toBe(200);
    expect(await mails(email('hire'), 'account.access_changed')).toHaveLength(2);
    expect(await bell({ adminStaffId: staff.hire.id, title: 'Your access has changed' })).toHaveLength(2);
  });

  it('when their password or two-step sign-in is reset, and when they are turned off', async () => {
    await as('root').post(`/v1/admin/console/staff/${staff.hire.id}/reset-password`).send({});
    // Security phase: the acting admin confirms with a code sent to their own address.
    await as('root').post('/v1/auth/2fa/email-code').send({ purpose: 'staff.mfa_reset' });
    const codeMail = [...sentMailbox].reverse().find((m) => m.to === email('root') && /security code/i.test(m.subject));
    const emailCode = />(\d{6})</.exec(codeMail?.html ?? '')?.[1];
    const reset = await as('root').post(`/v1/admin/console/staff/${staff.hire.id}/2fa/reset`).send({ emailCode });
    expect(reset.status).toBe(200);
    await as('root').patch(`/v1/admin/console/staff/${staff.hire.id}`).send({ status: 'DISABLED' });
    for (const key of ['account.password_reset_by_admin', 'account.two_factor_reset', 'account.disabled']) {
      expect(await mails(email('hire'), key), key).toHaveLength(1);
    }
  });

  it('when they change their own password', async () => {
    const res = await as('seller')
      .post('/v1/auth/password')
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(await mails(email('seller'), 'account.password_changed')).toHaveLength(1);
  });
});

describe('leads reach the right people', () => {
  it('a lead given to somebody reaches them, and not when they took it themselves', async () => {
    const created = await as('root')
      .post('/v1/admin/leads')
      .send({
        companyName: `Given Co ${suffix}`,
        contactName: 'Asha',
        email: email('lead1'),
        ownerId: staff.seller.id,
      });
    expect(created.status).toBe(201);
    made.leads.push(created.body.data.id);
    expect(await mails(email('seller'), 'lead.assigned')).toHaveLength(1);

    const mine = await as('root')
      .post('/v1/admin/leads')
      .send({
        companyName: `Mine Co ${suffix}`,
        contactName: 'Asha',
        email: email('lead2'),
        ownerId: staff.root.id,
      });
    made.leads.push(mine.body.data.id);
    expect(await mails(email('root'), 'lead.assigned')).toHaveLength(0);
  });

  it('a new enquiry: the enquirer is thanked, people who work leads get one email each', async () => {
    const res = await captureLead({
      payload: { companyName: `Enquiry Co ${suffix}`, contactName: 'Kabir Das', email: email('enquirer') },
      referrer: null,
    });
    made.leads.push(res.id);
    // Fire-and-forget in the service; give it a moment to land.
    await new Promise((resolve) => {
      setTimeout(resolve, 800);
    });

    expect(await mails(email('enquirer'), 'lead.acknowledged')).toHaveLength(1);
    expect(await mails(email('seller'), 'lead.new_internal')).toHaveLength(1); // once, not twice
    expect(await mails(email('finance'), 'lead.new_internal')).toHaveLength(0); // cannot work leads
  });

  it('the bell for a new lead rings for people who can open leads only', async () => {
    const { eventId } = await emitEvent('lead.submitted', {
      leadId: '00000000-0000-4000-8000-000000000000',
      companyName: `Bell Co ${suffix}`,
      contactName: 'X',
      email: email('bell'),
    });
    const rows = await bell({ eventId });
    const who = new Set(rows.map((row) => row.adminStaffId));
    expect(who.has(staff.seller.id)).toBe(true);
    expect(who.has(staff.support.id)).toBe(true); // Support may read leads
    expect(who.has(staff.finance.id)).toBe(false); // Finance may not
  });
});

describe('a workspace member hears what was done to their account', () => {
  it('added, role changed, removed', async () => {
    const added = await as('owner')
      .post('/v1/tenant/team')
      .send({
        firstName: 'Kiran',
        lastName: 'Rao',
        email: email('kiran'),
        role: 'EDITOR',
        setup: 'password',
      });
    expect(added.status).toBe(201);
    expect(await mails(email('kiran'), 'member.account_created')).toHaveLength(1);

    await as('owner').patch(`/v1/tenant/team/${added.body.data.id}/role`).send({ role: 'DEVELOPER' });
    expect(await mails(email('kiran'), 'account.access_changed')).toHaveLength(1);

    expect((await as('owner').delete(`/v1/tenant/team/${added.body.data.id}`)).status).toBe(204);
    expect(await mails(email('kiran'), 'account.disabled')).toHaveLength(1);
  });
});
