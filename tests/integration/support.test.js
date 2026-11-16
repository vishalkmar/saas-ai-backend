/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 31, module 31.08 — the ticket lifecycle, end to end.
 *
 * Two workspaces, one on a plan with priority support and one without, and
 * three members of staff: a support agent who works tickets, a salesperson who
 * may read the queue but not answer it, and a finance admin.
 */

const { createApp } = await import('../../src/app.js');
const { runSupportSweep } = await import('../../src/services/support.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const HOUR = 3_600_000;

const cleanup = { tenants: [], plans: [], staff: [] };
const tokens = {};
const ids = {};

const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    patch: (path) => auth(request(app).patch(path)),
  };
};

const raise = (who = 'ownerA', body = {}) =>
  as(who)
    .post('/v1/tickets')
    .send({
      subject: 'Widget not loading',
      description: 'The chat bubble never appears on checkout.',
      ...body,
    });

const row = (id) => runAsSystem('read ticket', () => prisma.supportTicket.findUnique({ where: { id } }));
const events = (type, where = {}) =>
  runAsSystem('read events', () => prisma.notificationEvent.findMany({ where: { type, ...where } }));

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('support fixtures', async () => {
    for (const [key, features] of [
      ['a', {}],
      ['b', { priority_support: true }],
    ]) {
      const plan = await prisma.plan.create({
        data: { key: `sup-${key}-${suffix}`, name: `Sup ${key}`, currency: 'INR' },
      });
      cleanup.plans.push(plan.id);
      const version = await prisma.planVersion.create({
        data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 1000, features },
      });
      const tenant = await prisma.tenant.create({
        data: {
          slug: `sup-${key}-${suffix}`,
          name: `Support ${key.toUpperCase()}`,
          status: 'ACTIVE',
          contactEmail: `sup-${key}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);
      ids[`tenant${key.toUpperCase()}`] = tenant.id;
      await prisma.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          planVersionId: version.id,
          status: 'ACTIVE',
          amountMinor: 1000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });
      for (const role of ['OWNER', 'DEVELOPER']) {
        await prisma.tenantUser.create({
          data: {
            tenantId: tenant.id,
            email: `sup-${key}-${role.toLowerCase()}-${suffix}@test.dev`,
            passwordHash,
            firstName: role,
            lastName: key,
            role,
            status: 'ACTIVE',
          },
        });
      }
    }

    for (const role of ['SUPPORT_AGENT', 'SALES', 'FINANCE_ADMIN']) {
      const staff = await prisma.adminStaff.create({
        data: {
          email: `sup-${role.toLowerCase()}-${suffix}@test.dev`,
          passwordHash,
          firstName: role === 'SUPPORT_AGENT' ? 'Neha' : 'S',
          lastName: role,
          role,
          status: 'ACTIVE',
        },
      });
      cleanup.staff.push(staff.id);
      ids[role] = staff.id;
    }
  });

  const login = async (path, email) =>
    (await request(app).post(path).send({ email, password: PASSWORD })).body.accessToken;
  tokens.ownerA = await login('/v1/auth/login', `sup-a-owner-${suffix}@test.dev`);
  tokens.devA = await login('/v1/auth/login', `sup-a-developer-${suffix}@test.dev`);
  tokens.ownerB = await login('/v1/auth/login', `sup-b-owner-${suffix}@test.dev`);
  tokens.agent = await login('/v1/auth/admin/login', `sup-support_agent-${suffix}@test.dev`);
  tokens.sales = await login('/v1/auth/admin/login', `sup-sales-${suffix}@test.dev`);
}, 120_000);

afterEach(async () => {
  await runAsSystem('reset tickets', async () => {
    await prisma.supportTicket.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.notificationEvent.deleteMany({ where: { type: { startsWith: 'support.' } } });
  });
});

afterAll(async () => {
  await runAsSystem('support teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.auditLog.deleteMany({ where: { entityType: 'SupportTicket' } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: cleanup.staff } } });
  });
}, 120_000);

// =============================================================================

describe('raising a ticket (31.01, 31.05)', () => {
  it('numbers it, sets the standard SLA and tells support', async () => {
    const res = await raise();
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: 'OPEN',
      priority: 'NORMAL',
      slaTier: 'standard',
      messages: [],
    });
    expect(res.body.data.number).toMatch(/^TCK-\d{4,}$/);

    const ticket = await row(res.body.data.id);
    expect(ticket.firstResponseDueAt - ticket.createdAt).toBe(24 * HOUR);
    expect(ticket.resolutionDueAt - ticket.createdAt).toBe(120 * HOUR);
    expect(ticket.slaDueAt).toEqual(ticket.firstResponseDueAt);

    expect(await events('support.ticket_raised')).toHaveLength(1);
  });

  it('gives a priority-support plan the faster tier', async () => {
    const res = await raise('ownerB', { priority: 'URGENT' });
    const ticket = await row(res.body.data.id);
    expect(ticket.slaTier).toBe('priority');
    expect(ticket.firstResponseDueAt - ticket.createdAt).toBe(1 * HOUR);
  });

  it('lets any member raise one, and shows the workspace its own tickets only', async () => {
    expect((await raise('devA')).status).toBe(201);
    await raise('ownerB');

    const mine = await as('ownerA').get('/v1/tickets');
    expect(mine.body.data).toHaveLength(1);

    const theirs = await as('ownerB').get(`/v1/tickets/${mine.body.data[0].id}`);
    expect(theirs.status).toBe(404);
  });

  it('validates what is raised', async () => {
    expect((await raise('ownerA', { subject: 'hi' })).status).toBe(422);
    expect((await raise('ownerA', { priority: 'CRITICAL' })).status).toBe(422);
  });
});

describe('the thread (31.02)', () => {
  it('counts a public reply as the first response, moves the ticket on and tells the customer', async () => {
    const { body } = await raise();
    const id = body.data.id;

    const reply = await as('agent')
      .post(`/v1/admin/tickets/${id}/reply`)
      .send({ body: 'Looking into it now.' });
    expect(reply.status).toBe(200);
    expect(reply.body.data.status).toBe('IN_PROGRESS');

    const ticket = await row(id);
    expect(ticket.firstResponseAt).not.toBeNull();
    expect(ticket.slaDueAt).toEqual(ticket.resolutionDueAt);

    const seen = await as('ownerA').get(`/v1/tickets/${id}`);
    expect(seen.body.data.messages).toEqual([
      expect.objectContaining({ body: 'Looking into it now.', fromSupport: true, author: 'Neha (Support)' }),
    ]);

    const updates = await events('support.ticket_updated', { tenantId: ids.tenantA });
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({
      ticketStatus: 'In progress',
      authorName: 'Neha from Support',
    });
  });

  it('keeps internal notes from the customer entirely, and does not count them as a response', async () => {
    const { body } = await raise();
    const id = body.data.id;

    await as('agent')
      .post(`/v1/admin/tickets/${id}/reply`)
      .send({ body: 'Customer is on the old widget build.', internal: true });

    const seen = await as('ownerA').get(`/v1/tickets/${id}`);
    expect(JSON.stringify(seen.body)).not.toMatch(/old widget build/);
    expect((await row(id)).firstResponseAt).toBeNull();
    expect(await events('support.ticket_updated')).toHaveLength(0);

    const staffView = await as('agent').get(`/v1/admin/tickets/${id}`);
    expect(staffView.body.data.messages).toEqual([expect.objectContaining({ internal: true })]);
  });

  it('stops the clock while waiting on the customer, and moves the deadline back when they answer', async () => {
    const { body } = await raise();
    const id = body.data.id;

    await as('agent')
      .post(`/v1/admin/tickets/${id}/reply`)
      .send({ body: 'Which page?', status: 'WAITING_ON_CUSTOMER' });
    const waiting = await row(id);
    expect(waiting).toMatchObject({ status: 'WAITING_ON_CUSTOMER', slaDueAt: null });
    expect(waiting.slaPausedAt).not.toBeNull();

    // As if the customer took two days to answer.
    const pausedAt = new Date(Date.now() - 48 * HOUR);
    await runAsSystem('age the pause', () =>
      prisma.supportTicket.update({ where: { id }, data: { slaPausedAt: pausedAt } }),
    );

    const answer = await as('ownerA').post(`/v1/tickets/${id}/reply`).send({ body: 'The checkout page.' });
    expect(answer.body.data.status).toBe('OPEN');

    const resumed = await row(id);
    expect(resumed.slaPausedAt).toBeNull();
    const shift = resumed.resolutionDueAt - waiting.resolutionDueAt;
    expect(shift).toBeGreaterThanOrEqual(48 * HOUR - 5_000);
    expect(shift).toBeLessThanOrEqual(48 * HOUR + 5_000);

    expect(await events('support.ticket_customer_replied')).toHaveLength(1);
  });

  it('reopens a resolved ticket when the customer replies, and refuses replies once closed', async () => {
    const { body } = await raise();
    const id = body.data.id;

    await as('agent').post(`/v1/admin/tickets/${id}/reply`).send({ body: 'Fixed.', status: 'RESOLVED' });
    expect((await row(id)).resolvedAt).not.toBeNull();

    const reopen = await as('ownerA')
      .post(`/v1/tickets/${id}/reply`)
      .send({ body: 'Still broken on mobile.' });
    expect(reopen.body.data.status).toBe('OPEN');
    expect((await row(id)).resolvedAt).toBeNull();
    const [replied] = await events('support.ticket_customer_replied');
    expect(replied.payload.reopened).toBe(true);

    expect((await as('ownerA').post(`/v1/tickets/${id}/close`).send({})).body.data.status).toBe('CLOSED');
    expect((await as('ownerA').post(`/v1/tickets/${id}/reply`).send({ body: 'One more thing' })).status).toBe(
      409,
    );
    expect((await as('agent').patch(`/v1/admin/tickets/${id}`).send({ status: 'OPEN' })).status).toBe(409);
  });
});

describe('ownership and the queue (31.04, 31.07)', () => {
  it('assigns to support staff only, and filters the queue by owner', async () => {
    const { body } = await raise();
    const id = body.data.id;

    expect(
      (await as('agent').patch(`/v1/admin/tickets/${id}`).send({ assignedToId: ids.SALES })).status,
    ).toBe(422);

    const assigned = await as('agent')
      .patch(`/v1/admin/tickets/${id}`)
      .send({ assignedToId: ids.SUPPORT_AGENT });
    expect(assigned.body.data.assignedTo.id).toBe(ids.SUPPORT_AGENT);

    const mine = await as('agent').get('/v1/admin/tickets?assignee=me');
    expect(mine.body.data.map((t) => t.id)).toEqual([id]);
    const unassigned = await as('agent').get(`/v1/admin/tickets?assignee=unassigned&tenantId=${ids.tenantA}`);
    expect(unassigned.body.data).toEqual([]);

    const audit = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { entityId: id, action: 'support.ticket_assigned' } }),
    );
    expect(audit).toHaveLength(1);
  });

  it('lets Sales read the queue but not work it', async () => {
    const { body } = await raise();
    expect((await as('sales').get('/v1/admin/tickets')).status).toBe(200);
    expect(
      (await as('sales').post(`/v1/admin/tickets/${body.data.id}/reply`).send({ body: 'hi' })).status,
    ).toBe(403);
  });

  it('puts breached tickets first', async () => {
    const late = (await raise()).body.data.id;
    const fresh = (await raise('ownerA', { subject: 'Another question' })).body.data.id;
    await runAsSystem('breach one', () =>
      prisma.supportTicket.update({
        where: { id: late },
        data: { slaDueAt: new Date(Date.now() - HOUR), firstResponseDueAt: new Date(Date.now() - HOUR) },
      }),
    );

    const queue = await as('agent').get(`/v1/admin/tickets?tenantId=${ids.tenantA}`);
    expect(queue.body.data.map((t) => t.id)).toEqual([late, fresh]);
    expect(queue.body.data[0].sla.state).toBe('breached');
    expect(queue.body.summary.breached).toBeGreaterThanOrEqual(1);
  });

  it('re-sets the deadlines when the priority changes', async () => {
    const { body } = await raise();
    const id = body.data.id;
    await as('agent').patch(`/v1/admin/tickets/${id}`).send({ priority: 'URGENT' });

    const ticket = await row(id);
    expect(ticket.firstResponseDueAt - ticket.createdAt).toBe(4 * HOUR);
    expect(ticket.resolutionDueAt - ticket.createdAt).toBe(24 * HOUR);
  });
});

describe('the SLA sweep (31.03)', () => {
  it('announces each breach once per clock, and closes resolved tickets after a week', async () => {
    const id = (await raise()).body.data.id;
    await runAsSystem('breach it', () =>
      prisma.supportTicket.update({ where: { id }, data: { slaDueAt: new Date(Date.now() - HOUR) } }),
    );

    await runSupportSweep();
    await runSupportSweep();
    const breaches = await events('support.sla_breached');
    expect(breaches).toHaveLength(1);
    expect(breaches[0].payload).toMatchObject({ phase: 'first_response', ticketId: id });

    const resolved = (await raise('ownerA', { subject: 'Old resolved one' })).body.data.id;
    await runAsSystem('resolve long ago', () =>
      prisma.supportTicket.update({
        where: { id: resolved },
        data: { status: 'RESOLVED', resolvedAt: new Date(Date.now() - 8 * 86_400_000), slaDueAt: null },
      }),
    );
    const result = await runSupportSweep();
    expect(result.autoClosed).toBe(1);
    expect((await row(resolved)).status).toBe('CLOSED');
  });
});
