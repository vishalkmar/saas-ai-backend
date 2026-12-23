import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * A workspace's AI agents (`/v1/ai-agents`, 2026-12-07).
 *
 * What matters:
 * 1. Creating an agent issues its own test and live keys, shown once.
 * 2. Each key answers only as its own agent — two integrations on one account
 *    never cross.
 * 3. No workspace has more than five agents, and fewer if its plan says so.
 * 4. Deleting an agent stops its keys at once; the last agent cannot go.
 * 5. One workspace cannot touch another's agents.
 */

const { createApp } = await import('../../src/app.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const cleanup = { tenants: [], plans: [] };

const users = {};
const tokens = {};
const firstAgent = {};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});
const withKey = (key) => ({
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${key}`),
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${key}`),
});

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('agent fixtures', async () => {
    const make = async (label, maxAgents) => {
      const plan = await prisma.plan.create({
        data: { key: `agents-${label}-${suffix}`, name: `Agents ${label}`, currency: 'INR' },
      });
      cleanup.plans.push(plan.id);
      const version = await prisma.planVersion.create({
        data: versionData({
          planId: plan.id,
          version: 1,
          isCurrent: true,
          monthlyPriceMinor: 100_000,
          maxAgents,
          features: {},
        }), include: { limits: true },
      });
      const tenant = await prisma.tenant.create({
        data: {
          slug: `agents-${label}-${suffix}`,
          name: `Agents ${label}`,
          status: 'ACTIVE',
          contactEmail: `agents-${label}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);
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
      users[label] = await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `agents-${label}-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Owner',
          lastName: label,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });
      firstAgent[label] = await prisma.agent.create({
        data: { tenantId: tenant.id, name: 'Support', slug: 'default', isDefault: true },
      });
      return tenant;
    };

    // A plan that allows ten still stops at five; one that allows two stops at two.
    const tenantA = await make('a', 10);
    await make('b', 2);
    users.editor = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `agents-editor-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Neha',
        lastName: 'K',
        role: 'EDITOR',
        status: 'ACTIVE',
      },
    });
  });

  tokens.a = await login(users.a.email);
  tokens.b = await login(users.b.email);
  tokens.editor = await login(users.editor.email);
});

afterAll(async () => {
  await runAsSystem('agent teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

// =============================================================================

describe('creating an agent', () => {
  let created;

  it('lists the workspace’s agents and how many it may have', async () => {
    const res = await as(tokens.a).get('/v1/ai-agents');
    expect(res.status).toBe(200);
    expect(res.body.data.limit).toBe(5);
    expect(res.body.data.agents.map((agent) => agent.name)).toEqual(['Support']);
  });

  it('creates the agent with its own test and live key, shown once', async () => {
    const res = await as(tokens.a).post('/v1/ai-agents').send({ name: 'Sales Bot' });
    expect(res.status).toBe(201);
    created = res.body.data;

    expect(created.agent).toMatchObject({ name: 'Sales Bot', slug: 'sales-bot', isDefault: false });
    expect(created.secrets.map((secret) => secret.type)).toEqual(['TEST', 'LIVE']);
    expect(created.secrets[0].key).toMatch(/^sk_test_/);
    expect(created.secrets[1].key).toMatch(/^sk_live_/);

    // The list shows the keys' prefixes, never their secrets.
    const listed = (await as(tokens.a).get('/v1/ai-agents')).body.data.agents.find(
      (agent) => agent.id === created.agent.id,
    );
    expect(listed.keys).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain(created.secrets[1].key);
  });

  it('answers with that agent, and refuses to answer as another', async () => {
    const test = created.secrets[0].key;
    const reply = await withKey(test).post('/v1/chat').send({ question: 'Hello?' });
    expect(reply.status).toBe(200);
    expect(reply.body.data.testMode).toBe(true);
    expect(reply.body.data.answer).toContain('Sales Bot');

    const crossed = await withKey(test)
      .post('/v1/chat')
      .send({ question: 'Hello?', agentId: firstAgent.a.id });
    expect(crossed.status).toBe(403);

    const agents = await withKey(created.secrets[1].key).get('/v1/agents');
    expect(agents.status).toBe(200);
  });

  it('refuses a second agent with the same name', async () => {
    const res = await as(tokens.a).post('/v1/ai-agents').send({ name: 'sales bot' });
    expect(res.status).toBe(422);
  });

  it('replaces an agent’s key of that type: one test and one live key each (2026-12-10)', async () => {
    const first = (await as(tokens.a).post(`/v1/ai-agents/${created.agent.id}/keys`).send({ type: 'LIVE' })).body
      .data;
    expect(first.key).toMatch(/^sk_live_/);
    expect((await withKey(first.key).post('/v1/chat').send({ question: 'Hi' })).status).not.toBe(401);

    const second = await as(tokens.a).post(`/v1/ai-agents/${created.agent.id}/keys`).send({ type: 'LIVE' });
    expect(second.status).toBe(201);
    expect(second.body.data.replaced).toBe(1);
    // The old key stops working the moment the new one exists.
    expect((await withKey(first.key).post('/v1/chat').send({ question: 'Hi' })).status).toBe(401);

    const row = (await as(tokens.a).get('/v1/ai-agents')).body.data.agents.find((a) => a.id === created.agent.id);
    expect(row.keys.filter((key) => key.type === 'LIVE')).toHaveLength(1);
    expect(row.liveKey.keyPrefix).toBe(second.body.data.keyPrefix);
    expect(row.testKey).not.toBeNull();
  });

  it('renames an agent', async () => {
    const res = await as(tokens.a).patch(`/v1/ai-agents/${created.agent.id}`).send({ name: 'Sales AI' });
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe('Sales AI');
  });

  it('is not open to an editor', async () => {
    const res = await as(tokens.editor).post('/v1/ai-agents').send({ name: 'Editor Bot' });
    expect(res.status).toBe(403);
    expect((await as(tokens.editor).get('/v1/ai-agents')).status).toBe(200);
  });
});

describe('limits', () => {
  it('stops at five agents however generous the plan', async () => {
    const existing = (await as(tokens.a).get('/v1/ai-agents')).body.data.agents.length;
    for (let n = existing; n < 5; n += 1) {
      const res = await as(tokens.a)
        .post('/v1/ai-agents')
        .send({ name: `Agent ${n}` });
      expect(res.status).toBe(201);
    }
    const sixth = await as(tokens.a).post('/v1/ai-agents').send({ name: 'One too many' });
    expect(sixth.status).toBe(409);
    expect(sixth.body.error.code).toBe('AGENT_LIMIT_REACHED');
  });

  it('stops at the plan’s number when it is lower', async () => {
    expect((await as(tokens.b).post('/v1/ai-agents').send({ name: 'Second' })).status).toBe(201);
    const third = await as(tokens.b).post('/v1/ai-agents').send({ name: 'Third' });
    expect(third.status).toBe(409);
    expect(third.body.error.details.limit).toBe(2);
  });
});

describe('deleting', () => {
  it('stops the agent’s keys at once and hands "default" to another agent', async () => {
    const made = (await as(tokens.b).get('/v1/ai-agents')).body.data.agents;
    const second = made.find((agent) => agent.name === 'Second');
    const key = (await as(tokens.b).post(`/v1/ai-agents/${second.id}/keys`).send({ type: 'TEST' })).body.data
      .key;
    expect((await withKey(key).post('/v1/chat').send({ question: 'Hi' })).status).toBe(200);

    const removed = await as(tokens.b).delete(`/v1/ai-agents/${firstAgent.b.id}`);
    expect(removed.status).toBe(200);
    const after = (await as(tokens.b).get('/v1/ai-agents')).body.data.agents;
    expect(after.map((agent) => agent.name)).toEqual(['Second']);
    expect(after[0].isDefault).toBe(true);

    const gone = await as(tokens.b).delete(`/v1/ai-agents/${second.id}`);
    expect(gone.status).toBe(422);
    expect((await withKey(key).post('/v1/chat').send({ question: 'Hi' })).status).toBe(200);
  });

  it('revokes a deleted agent’s keys', async () => {
    const made = await as(tokens.b).post('/v1/ai-agents').send({ name: 'Short lived' });
    const key = made.body.data.secrets[0].key;
    expect((await as(tokens.b).delete(`/v1/ai-agents/${made.body.data.agent.id}`)).status).toBe(200);
    expect((await withKey(key).post('/v1/chat').send({ question: 'Hi' })).status).toBe(401);
  });
});

describe('isolation', () => {
  it('never lets one workspace see or change another’s agent', async () => {
    const id = firstAgent.a.id;
    expect((await as(tokens.b).patch(`/v1/ai-agents/${id}`).send({ name: 'Mine now' })).status).toBe(404);
    expect((await as(tokens.b).delete(`/v1/ai-agents/${id}`)).status).toBe(404);
    expect((await as(tokens.b).post(`/v1/ai-agents/${id}/keys`).send({ type: 'LIVE' })).status).toBe(404);
    const listed = (await as(tokens.b).get('/v1/ai-agents')).body.data.agents;
    expect(listed.some((agent) => agent.id === id)).toBe(false);
  });
});
