import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { TenantIsolationError } from '../../src/lib/errors.js';
import { runWithContext } from '../../src/lib/request-context.js';
import {
  ADMIN_WIDE_MODELS,
  TENANT_SCOPED_MODELS,
  assertBelongsToCurrentTenant,
  isSystemScope,
  runAsSystem,
} from '../../src/lib/tenant-scope.js';

/**
 * Models that carry a `tenantId` column but are deliberately not auto-filtered.
 * Anything here must also be in ADMIN_WIDE_MODELS with a documented reason.
 */
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const modelsWithTenantId = Prisma.dmmf.datamodel.models
  .filter((model) => model.fields.some((field) => field.name === 'tenantId'))
  .map((model) => model.name);

describe('tenant-scope: model registry', () => {
  it('every model carrying tenantId is either auto-scoped or explicitly admin-wide', () => {
    const unregistered = modelsWithTenantId.filter(
      (name) => !TENANT_SCOPED_MODELS.has(name) && !ADMIN_WIDE_MODELS.has(name),
    );

    expect(
      unregistered,
      `These models have a tenant_id column but no isolation policy. Add each to ` +
        `TENANT_SCOPED_MODELS (auto-filtered) or ADMIN_WIDE_MODELS (with a reason) ` +
        `in src/lib/tenant-scope.js: ${unregistered.join(', ')}`,
    ).toEqual([]);
  });

  it('does not list models that no longer have a tenantId column', () => {
    const stale = [...TENANT_SCOPED_MODELS].filter((name) => !modelsWithTenantId.includes(name));
    expect(stale, `Stale entries in TENANT_SCOPED_MODELS: ${stale.join(', ')}`).toEqual([]);
  });

  it('registers the models the spec calls tenant-scoped', () => {
    for (const model of ['Agent', 'DataSource', 'KnowledgeChunk', 'Conversation', 'Message', 'ApiKey']) {
      expect(TENANT_SCOPED_MODELS.has(model), `${model} must be tenant-scoped`).toBe(true);
    }
  });
});

describe('tenant-scope: system escape hatch', () => {
  it('is off by default', () => {
    expect(isSystemScope()).toBe(false);
  });

  it('is on inside runAsSystem and off again afterwards', async () => {
    // runAsSystem awaits its callback inside the scope and therefore always
    // returns a promise — see the note in src/lib/tenant-scope.js on why lazy
    // Prisma promises make that the only safe contract.
    await expect(runAsSystem('unit test', () => isSystemScope())).resolves.toBe(true);
    expect(isSystemScope()).toBe(false);
  });

  it('does not leak into a sibling async task', async () => {
    const results = await Promise.all([
      runAsSystem('job sweep', async () => {
        await sleep(5);
        return isSystemScope();
      }),
      (async () => {
        await sleep(1);
        return isSystemScope();
      })(),
    ]);

    expect(results).toEqual([true, false]);
  });
});

describe('tenant-scope: assertBelongsToCurrentTenant', () => {
  const TENANT_A = '11111111-1111-1111-1111-111111111111';
  const TENANT_B = '22222222-2222-2222-2222-222222222222';

  it('passes a row belonging to the current tenant', () => {
    const row = { id: 'x', tenantId: TENANT_A };
    runWithContext({ tenantId: TENANT_A }, () => {
      expect(assertBelongsToCurrentTenant(row)).toBe(row);
    });
  });

  it('rejects a row belonging to another tenant', () => {
    runWithContext({ tenantId: TENANT_A }, () => {
      expect(() => assertBelongsToCurrentTenant({ id: 'x', tenantId: TENANT_B }, 'agent')).toThrow(
        TenantIsolationError,
      );
    });
  });

  it('rejects when there is no tenant in context at all', () => {
    runWithContext({ tenantId: null }, () => {
      expect(() => assertBelongsToCurrentTenant({ id: 'x', tenantId: TENANT_A })).toThrow(
        TenantIsolationError,
      );
    });
  });

  it('passes null through untouched so optional lookups stay ergonomic', () => {
    runWithContext({ tenantId: TENANT_A }, () => {
      expect(assertBelongsToCurrentTenant(null)).toBeNull();
    });
  });
});
