import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TenantIsolationError } from '../../src/lib/errors.js';
import { prisma } from '../../src/lib/prisma.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 1, module 1.14 — cross-tenant leakage must be impossible.
 *
 * These run against a real database, because the thing under test is what
 * Prisma actually sends to Postgres. A mocked client would happily "prove"
 * isolation that the real query layer does not have.
 *
 * Every assertion here is written from the attacker's side: given a valid
 * session for tenant A, can any operation reach a row owned by tenant B?
 */

const suffix = Date.now();
let tenantA;
let tenantB;
let agentA;
let agentB;

/**
 * Act as a logged-in user of the given tenant.
 *
 * The callback is `await`ed *inside* the context. A Prisma promise is lazy — it
 * does not run until awaited — so handing one back to be awaited outside the
 * scope would execute it with no tenant in context. `runAsSystem` awaits
 * internally for exactly this reason; `runWithContext` cannot, because Express
 * middleware calls it with a synchronous `() => next()`.
 */
const asTenant = (tenant, fn) =>
  runWithContext({ tenantId: tenant.id, actorType: 'TENANT_USER', requestId: 'test' }, async () => fn());

const asSystem = runAsSystem;

beforeAll(async () => {
  await runAsSystem('test fixture setup', async () => {
    tenantA = await prisma.tenant.create({
      data: { slug: `iso-a-${suffix}`, name: 'Isolation A', contactEmail: `a-${suffix}@test.dev` },
    });
    tenantB = await prisma.tenant.create({
      data: { slug: `iso-b-${suffix}`, name: 'Isolation B', contactEmail: `b-${suffix}@test.dev` },
    });

    agentA = await prisma.agent.create({
      data: { tenantId: tenantA.id, name: 'Agent A', slug: 'agent-a' },
    });
    agentB = await prisma.agent.create({
      data: { tenantId: tenantB.id, name: 'Agent B', slug: 'agent-b' },
    });

    await prisma.dataSource.create({
      data: { tenantId: tenantB.id, agentId: agentB.id, name: 'B secret handbook.pdf', type: 'PDF' },
    });
  });
});

afterAll(async () => {
  await runAsSystem('test fixture teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA?.id, tenantB?.id].filter(Boolean) } } });
  });
});

describe('reads cannot cross a tenant boundary', () => {
  it('findMany returns only the current tenant’s rows', async () => {
    const agents = await asTenant(tenantA, () => prisma.agent.findMany());

    expect(agents).toHaveLength(1);
    expect(agents[0].id).toBe(agentA.id);
  });

  it('findFirst cannot be steered at another tenant’s row by id', async () => {
    const found = await asTenant(tenantA, () => prisma.agent.findFirst({ where: { id: agentB.id } }));
    expect(found).toBeNull();
  });

  it('findUnique on another tenant’s id returns null, not the row', async () => {
    const found = await asTenant(tenantA, () => prisma.agent.findUnique({ where: { id: agentB.id } }));
    expect(found).toBeNull();
  });

  it('findUniqueOrThrow on another tenant’s id raises an isolation error', async () => {
    await expect(
      asTenant(tenantA, () => prisma.agent.findUniqueOrThrow({ where: { id: agentB.id } })),
    ).rejects.toThrow(TenantIsolationError);
  });

  it('count only counts the current tenant', async () => {
    const count = await asTenant(tenantA, () => prisma.dataSource.count());
    expect(count).toBe(0); // the only DataSource in this fixture belongs to B
  });

  it('a compound unique lookup cannot reach another tenant’s row', async () => {
    const found = await asTenant(tenantA, () =>
      prisma.agent.findUnique({ where: { tenantId_slug: { tenantId: tenantB.id, slug: 'agent-b' } } }),
    );
    expect(found).toBeNull();
  });

  it('explicitly asking for another tenant is rejected, not silently widened', async () => {
    await expect(
      asTenant(tenantA, () => prisma.agent.findMany({ where: { tenantId: tenantB.id } })),
    ).rejects.toThrow(TenantIsolationError);
  });

  it('the Tenant table itself is scoped to the caller’s own tenant', async () => {
    const tenants = await asTenant(tenantA, () => prisma.tenant.findMany());

    expect(tenants).toHaveLength(1);
    expect(tenants[0].id).toBe(tenantA.id);
  });
});

describe('writes cannot cross a tenant boundary', () => {
  it('update cannot modify another tenant’s row', async () => {
    await expect(
      asTenant(tenantA, () => prisma.agent.update({ where: { id: agentB.id }, data: { name: 'pwned' } })),
    ).rejects.toThrow();

    const untouched = await asSystem('verify', () => prisma.agent.findUnique({ where: { id: agentB.id } }));
    expect(untouched.name).toBe('Agent B');
  });

  it('updateMany silently affects zero of another tenant’s rows', async () => {
    const result = await asTenant(tenantA, () =>
      prisma.agent.updateMany({ where: { id: agentB.id }, data: { name: 'pwned' } }),
    );

    expect(result.count).toBe(0);
  });

  it('delete cannot remove another tenant’s row', async () => {
    await expect(
      asTenant(tenantA, () => prisma.agent.delete({ where: { id: agentB.id } })),
    ).rejects.toThrow();

    const stillThere = await asSystem('verify', () => prisma.agent.findUnique({ where: { id: agentB.id } }));
    expect(stillThere).not.toBeNull();
  });

  it('deleteMany cannot wipe another tenant’s rows', async () => {
    const result = await asTenant(tenantA, () => prisma.agent.deleteMany({}));
    expect(result.count).toBe(1); // only A's own agent

    const bSurvives = await asSystem('verify', () => prisma.agent.findUnique({ where: { id: agentB.id } }));
    expect(bSurvives).not.toBeNull();

    // restore the fixture for any later test in this file
    agentA = await asSystem('restore', () =>
      prisma.agent.create({ data: { tenantId: tenantA.id, name: 'Agent A', slug: 'agent-a' } }),
    );
  });

  it('create stamps the caller’s tenant even when none is supplied', async () => {
    const created = await asTenant(tenantA, () =>
      prisma.agent.create({ data: { name: 'Implicit', slug: `implicit-${suffix}` } }),
    );

    expect(created.tenantId).toBe(tenantA.id);
  });

  it('create cannot plant a row inside another tenant', async () => {
    await expect(
      asTenant(tenantA, () =>
        prisma.agent.create({
          data: { tenantId: tenantB.id, name: 'Planted', slug: `planted-${suffix}` },
        }),
      ),
    ).rejects.toThrow();

    const bAgents = await asSystem('verify', () =>
      prisma.agent.findMany({ where: { tenantId: tenantB.id } }),
    );
    expect(bAgents.map((a) => a.name)).not.toContain('Planted');
  });
});

describe('an unscoped query is refused outright', () => {
  it('rejects a tenant-scoped read with no tenant in context', async () => {
    await expect(runWithContext({ tenantId: null }, () => prisma.agent.findMany())).rejects.toThrow(
      TenantIsolationError,
    );
  });

  it('rejects a tenant-scoped write with no tenant in context', async () => {
    await expect(
      runWithContext({ tenantId: null }, () =>
        prisma.agent.create({ data: { name: 'Orphan', slug: `orphan-${suffix}` } }),
      ),
    ).rejects.toThrow(TenantIsolationError);
  });

  it('allows deliberate cross-tenant access inside runAsSystem', async () => {
    const all = await asSystem('admin listing', () =>
      prisma.agent.findMany({ where: { tenantId: { in: [tenantA.id, tenantB.id] } } }),
    );

    expect(all.length).toBeGreaterThanOrEqual(2);
  });
});
