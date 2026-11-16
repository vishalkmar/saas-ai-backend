import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 32, module 32.03 — tenant isolation under concurrency.
 *
 * The isolation tests from Phases 1 and 30 prove that one request cannot reach
 * another tenant's rows. They do it one request at a time. What they cannot
 * show is the failure that only exists under load: the tenant id lives in
 * AsyncLocalStorage, and a context that leaks between interleaved requests —
 * a cached client, a module-level variable, a promise resolved in the wrong
 * scope — serves tenant A's rows to tenant B only when both are in flight at
 * once. That bug passes every sequential test ever written.
 *
 * So: six workspaces, hundreds of requests in flight together, every response
 * checked against the workspace that asked.
 */

const { createApp } = await import('../../src/app.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const TENANTS = 6;
const TICKETS_EACH = 4;
const ROUNDS = 15; // × 6 tenants × 4 request kinds = 360 requests in flight

const cleanup = { tenants: [] };
/** @type {{id: string, token: string, ticketIds: Set<string>, ticketNumbers: Set<string>}[]} */
const workspaces = [];

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('isolation stress fixtures', async () => {
    for (let i = 0; i < TENANTS; i += 1) {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `iso-${i}-${suffix}`,
          name: `Isolation ${i}`,
          status: 'ACTIVE',
          contactEmail: `iso-${i}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);

      await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `iso-${i}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Iso',
          lastName: String(i),
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      const tickets = [];
      for (let t = 0; t < TICKETS_EACH; t += 1) {
        tickets.push(
          await prisma.supportTicket.create({
            data: {
              tenantId: tenant.id,
              number: `ISO-${suffix}-${i}-${t}`,
              subject: `Tenant ${i} ticket ${t}`,
              description: `Belongs to workspace ${i} only.`,
            },
          }),
        );
      }

      workspaces.push({
        id: tenant.id,
        token: null,
        ticketIds: new Set(tickets.map((ticket) => ticket.id)),
        ticketNumbers: new Set(tickets.map((ticket) => ticket.number)),
      });
    }
  });

  for (const [i, workspace] of workspaces.entries()) {
    const res = await request(app)
      .post('/v1/auth/login')
      .send({ email: `iso-${i}-owner-${suffix}@test.dev`, password: PASSWORD });
    expect(res.status).toBe(200);
    workspace.token = res.body.accessToken;
  }
}, 120_000);

afterAll(async () => {
  await runAsSystem('isolation stress teardown', () =>
    prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } }),
  );
});

/** Someone else's ticket, chosen so every tenant probes every other. */
const foreignTicket = (index, round) => {
  const other = workspaces[(index + 1 + (round % (TENANTS - 1))) % TENANTS];
  return [...other.ticketIds][round % TICKETS_EACH];
};

describe('tenant isolation under concurrent load (32.03)', () => {
  it('never serves one workspace’s rows to another while hundreds of requests interleave', async () => {
    const calls = [];

    for (let round = 0; round < ROUNDS; round += 1) {
      workspaces.forEach((workspace, index) => {
        const auth = (r) => r.set('Authorization', `Bearer ${workspace.token}`);
        const own = [...workspace.ticketIds][round % TICKETS_EACH];

        calls.push(
          auth(request(app).get('/v1/tickets')).then((res) => ({ kind: 'list', index, res })),
          auth(request(app).get(`/v1/tickets/${own}`)).then((res) => ({ kind: 'own', index, res, own })),
          auth(request(app).get(`/v1/tickets/${foreignTicket(index, round)}`)).then((res) => ({
            kind: 'foreign',
            index,
            res,
          })),
          auth(request(app).get('/v1/tenant/me')).then((res) => ({ kind: 'me', index, res })),
        );
      });
    }

    const results = await Promise.all(calls);
    expect(results).toHaveLength(ROUNDS * TENANTS * 4);

    const problems = [];
    for (const { kind, index, res, own } of results) {
      const workspace = workspaces[index];

      if (res.status === 429) {
        problems.push(`${kind} for tenant ${index} was rate limited — raise the limit, not the load`);
        continue;
      }

      if (kind === 'list') {
        if (res.status !== 200) problems.push(`list ${index}: ${res.status}`);
        const numbers = res.body.data.map((ticket) => ticket.number);
        const leaked = numbers.filter((number) => !workspace.ticketNumbers.has(number));
        if (leaked.length) problems.push(`list for tenant ${index} contained ${leaked.join(', ')}`);
        if (numbers.length !== TICKETS_EACH) problems.push(`list ${index} had ${numbers.length} tickets`);
      }

      if (kind === 'own') {
        if (res.status !== 200 || res.body.data.id !== own) {
          problems.push(`own ticket for tenant ${index}: ${res.status} ${res.body.data?.id}`);
        }
      }

      // 404, not 403: a 403 would confirm that the id exists somewhere.
      if (kind === 'foreign' && res.status !== 404) {
        problems.push(`foreign ticket served to tenant ${index}: ${res.status}`);
      }

      if (kind === 'me') {
        const tenantId = res.body.data?.id;
        if (res.status !== 200 || tenantId !== workspace.id) {
          problems.push(`/tenant/me for tenant ${index} answered ${res.status} as ${tenantId}`);
        }
      }
    }

    expect(problems).toEqual([]);
  }, 120_000);

  it('keeps each context to itself when service code awaits in between', async () => {
    /*
     * The same property one layer down, without HTTP in the way: many
     * contexts, each yielding to the event loop between queries so their
     * continuations interleave as badly as they can.
     */
    const yieldNow = () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      });

    const runs = Array.from({ length: 300 }, (_, n) => {
      const workspace = workspaces[n % TENANTS];
      return runWithContext(
        { tenantId: workspace.id, actorType: 'TENANT_USER', requestId: `stress-${n}` },
        async () => {
          await yieldNow();
          const first = await prisma.supportTicket.findMany({ select: { tenantId: true, id: true } });
          await yieldNow();
          const count = await prisma.supportTicket.count();
          return { workspace, first, count };
        },
      );
    });

    const results = await Promise.all(runs);
    for (const { workspace, first, count } of results) {
      expect(count).toBe(TICKETS_EACH);
      expect(first.every((row) => row.tenantId === workspace.id)).toBe(true);
    }
  }, 60_000);
});
