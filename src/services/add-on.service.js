import { limitFor } from '../config/limits.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { auditSnapshot, recordAudit } from './audit.service.js';
import { forgetEntitlements } from './entitlement.service.js';

/**
 * Add-ons: extra room on top of a plan, e.g. "+10 GB storage" (Phase 48.6;
 * bought through checkout in 48.15).
 *
 * Never deleted — workspaces own them and invoices name them. Switched off
 * instead, which stops new purchases and keeps existing ones working.
 */

const SELLABLE = new Set(['level', 'period']);

export async function listAddOns() {
  const rows = await runAsSystem('list add-ons', () =>
    prisma.addOn.findMany({
      orderBy: [{ isActive: 'desc' }, { limitKey: 'asc' }, { priceMinor: 'asc' }],
      include: { _count: { select: { tenantAddOns: { where: { OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] } } } } },
    }),
  );
  return rows.map(present);
}

export async function createAddOn(input) {
  assertSellable(input.limitKey);
  const exists = await runAsSystem('check add-on key', () => prisma.addOn.findUnique({ where: { key: input.key } }));
  if (exists) throw new ConflictError(`An add-on with the key "${input.key}" already exists.`);

  const row = await runAsSystem('create an add-on', () =>
    prisma.addOn.create({ data: { ...input, amount: BigInt(input.amount) }, include: { _count: { select: { tenantAddOns: true } } } }),
  );
  await recordAudit({ action: 'add_on.created', entityType: 'AddOn', entityId: row.id, after: auditSnapshot(row, ['key', 'name', 'limitKey', 'priceMinor']) });
  return present(row);
}

export async function updateAddOn(id, patch) {
  const before = await runAsSystem('read an add-on', () => prisma.addOn.findUnique({ where: { id } }));
  if (!before) throw new NotFoundError('Add-on');

  const row = await runAsSystem('update an add-on', () =>
    prisma.addOn.update({
      where: { id },
      data: { ...patch, ...(patch.amount !== undefined ? { amount: BigInt(patch.amount) } : {}) },
      include: { _count: { select: { tenantAddOns: true } } },
    }),
  );
  // What an add-on adds can change what every owner may do.
  forgetEntitlements();
  await recordAudit({
    action: 'add_on.updated',
    entityType: 'AddOn',
    entityId: id,
    before: auditSnapshot(before, ['name', 'amount', 'priceMinor', 'isActive']),
    after: auditSnapshot(row, ['name', 'amount', 'priceMinor', 'isActive']),
  });
  return present(row);
}

function assertSellable(limitKey) {
  const definition = limitFor(limitKey);
  if (!definition || !SELLABLE.has(definition.kind)) {
    throw new ValidationError(
      [{ field: 'limitKey', message: 'Add-ons can raise how many things may exist, storage, or a monthly allowance.' }],
      'That limit cannot be sold as an add-on.',
    );
  }
}

function present(row) {
  const definition = limitFor(row.limitKey);
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    limitKey: row.limitKey,
    limitLabel: definition?.label ?? row.limitKey,
    unit: definition?.unit ?? null,
    amount: Number(row.amount),
    priceMinor: row.priceMinor,
    currency: row.currency,
    cycle: row.cycle,
    isActive: row.isActive,
    owners: row._count?.tenantAddOns ?? 0,
    createdAt: row.createdAt,
  };
}

// =============================================================================
//  A workspace's own add-ons (Phase 48.15)
// =============================================================================

/** What can be bought, and what this workspace has. */
export async function workspaceAddOns(tenantId) {
  const now = new Date();
  const [catalogue, owned] = await runAsSystem('workspace add-ons', () =>
    Promise.all([
      prisma.addOn.findMany({ where: { isActive: true }, orderBy: [{ limitKey: 'asc' }, { priceMinor: 'asc' }] }),
      prisma.tenantAddOn.findMany({
        where: { tenantId, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        include: { addOn: true },
        orderBy: { startsAt: 'asc' },
      }),
    ]),
  );
  return {
    available: catalogue.map(present),
    owned: owned.map((row) => ({
      id: row.id,
      quantity: row.quantity,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      addOn: present(row.addOn),
    })),
  };
}

/** Stop an add-on at the end of the paid period; it keeps working until then. */
export async function cancelWorkspaceAddOn(tenantId, id) {
  const row = await runAsSystem('read an owned add-on', () =>
    prisma.tenantAddOn.findFirst({ where: { id, tenantId, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] } }),
  );
  if (!row) throw new NotFoundError('Add-on');
  const subscription = await runAsSystem('period end', () =>
    prisma.subscription.findFirst({
      where: { tenantId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
      orderBy: { createdAt: 'desc' },
      select: { currentPeriodEnd: true },
    }),
  );
  const endsAt = subscription?.currentPeriodEnd ?? new Date();
  await runAsSystem('cancel an add-on', () => prisma.tenantAddOn.update({ where: { id: row.id }, data: { endsAt } }));
  forgetEntitlements(tenantId);
  await recordAudit({ action: 'add_on.cancelled', entityType: 'TenantAddOn', entityId: row.id, tenantId, after: { endsAt } });
  return { id: row.id, endsAt };
}

/**
 * Invoice lines for the add-ons a workspace keeps into a new period (Phase
 * 48.15): monthly price × quantity × months in the period.
 *
 * @param {string} tenantId
 * @param {Date} periodStart
 * @param {'MONTHLY'|'YEARLY'} cycle
 */
export async function renewalAddOnLines(tenantId, periodStart, cycle) {
  const rows = await runAsSystem('add-ons to renew', () =>
    prisma.tenantAddOn.findMany({
      where: { tenantId, startsAt: { lte: periodStart }, OR: [{ endsAt: null }, { endsAt: { gt: periodStart } }] },
      include: { addOn: true },
    }),
  );
  const months = cycle === 'YEARLY' ? 12 : 1;
  return rows.map((row) => ({
    description: `${row.addOn.name}${row.quantity > 1 ? ` × ${row.quantity}` : ''} — ${months === 12 ? 'a year' : 'a month'}`,
    quantity: row.quantity * months,
    unitAmountMinor: row.addOn.priceMinor,
    metadata: { addOnId: row.addOnId, tenantAddOnId: row.id },
  }));
}
