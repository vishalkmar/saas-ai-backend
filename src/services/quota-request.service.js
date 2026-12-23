import { limitFor } from '../config/limits.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { entitlementsWithUsage, forgetEntitlements, getLimit } from './entitlement.service.js';
import { emitEvent } from './notification.service.js';

const log = createLogger('quota-requests');

/**
 * Asking for more, and staff deciding (Phase 48.16).
 *
 * A workspace asks for a higher value of one limit with a reason. Staff see the
 * request beside the workspace's usage and approve (with the value they grant
 * and, if they like, an end date) or reject (with a note). Approval writes a
 * staff override, which entitlements apply at once. Staff can also set or
 * remove an override directly. Every decision is audited and both sides hear
 * about it.
 */

const OPEN_PER_WORKSPACE = 5;
const REQUESTABLE = new Set(['level', 'period']);

// -----------------------------------------------------------------------------
//  The workspace side
// -----------------------------------------------------------------------------

export async function listWorkspaceRequests(tenantId) {
  const rows = await runAsSystem('workspace quota requests', () =>
    prisma.quotaRequest.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 50 }),
  );
  return rows.map(present);
}

/**
 * @param {string} tenantId
 * @param {{ key: string, requestedValue: number, reason: string }} input
 * @param {{ userId?: string }} [actor]
 */
export async function requestMore(tenantId, { key, requestedValue, reason }, { userId } = {}) {
  const definition = limitFor(key);
  if (!definition || !REQUESTABLE.has(definition.kind)) {
    throw new ValidationError([{ field: 'key', message: 'Choose a limit you can ask to raise.' }], 'Choose a limit you can ask to raise.');
  }
  const current = await getLimit(tenantId, key);
  if (current.unlimited) throw new ConflictError('That limit is already unlimited on your plan.');
  if (!(requestedValue > current.value)) {
    throw new ValidationError([{ field: 'requestedValue', message: `Ask for more than your ${current.value.toLocaleString('en-IN')} now.` }], 'Ask for more than you have now.');
  }
  const open = await runAsSystem('open requests', () => prisma.quotaRequest.count({ where: { tenantId, status: 'PENDING' } }));
  if (open >= OPEN_PER_WORKSPACE) throw new ConflictError(`You have ${OPEN_PER_WORKSPACE} requests waiting. Wait for an answer before asking again.`);

  const row = await runAsSystem('ask for more', () =>
    prisma.quotaRequest.create({
      data: {
        tenantId,
        key,
        currentValue: BigInt(Math.round(current.value)),
        requestedValue: BigInt(Math.round(requestedValue)),
        reason: String(reason).trim().slice(0, 1000),
        requestedById: userId ?? null,
      },
    }),
  );
  const tenant = await runAsSystem('tenant name', () => prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }));
  await emitEvent(
    'usage.quota_requested',
    { tenantId, tenantName: tenant?.name, requestId: row.id, limitLabel: definition.label, requested: Number(row.requestedValue) },
    { tenantId },
  ).catch((error) => log.error({ err: error }, 'Could not announce a quota request'));
  return present(row);
}

export async function cancelRequest(tenantId, id) {
  const { count } = await runAsSystem('cancel a request', () =>
    prisma.quotaRequest.updateMany({ where: { id, tenantId, status: 'PENDING' }, data: { status: 'CANCELLED' } }),
  );
  if (count !== 1) throw new NotFoundError('Request');
  return { id, status: 'CANCELLED' };
}

// -----------------------------------------------------------------------------
//  The staff side
// -----------------------------------------------------------------------------

/** The queue, with each workspace's use of the limit asked about. */
export async function listQuotaRequests({ status = 'PENDING' } = {}) {
  const rows = await runAsSystem('quota request queue', () =>
    prisma.quotaRequest.findMany({
      where: status === 'ALL' ? {} : { status },
      orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' },
      take: 100,
      include: { tenant: { select: { id: true, name: true, slug: true } } },
    }),
  );
  const usage = new Map();
  for (const row of rows) {
    if (row.status !== 'PENDING' || usage.has(row.tenantId)) continue;
    usage.set(row.tenantId, await entitlementsWithUsage(row.tenantId).catch(() => null));
  }
  return rows.map((row) => {
    const limit = usage.get(row.tenantId)?.limits.find((item) => item.key === row.key);
    return {
      ...present(row),
      tenant: row.tenant,
      plan: usage.get(row.tenantId)?.plan ?? null,
      usage: limit ? { used: limit.used, value: limit.value, percentUsed: limit.percentUsed, source: limit.source } : null,
    };
  });
}

/**
 * @param {string} id
 * @param {{ value?: number, unlimited?: boolean, expiresAt?: Date|null, note?: string }} decision
 * @param {{ staffId?: string }} actor
 */
export async function approveRequest(id, { value, unlimited = false, expiresAt = null, note } = {}, { staffId } = {}) {
  const row = await pending(id);
  const granted = unlimited ? null : Math.round(value ?? Number(row.requestedValue));
  if (!unlimited && !(granted > 0)) throw new ValidationError([{ field: 'value', message: 'Grant a value above 0.' }], 'Grant a value above 0.');

  await setOverride(row.tenantId, row.key, { value: granted ?? 0, unlimited, expiresAt, reason: note || `Quota request ${row.id}`, quotaRequestId: row.id }, { staffId });
  const updated = await runAsSystem('approve a request', () =>
    prisma.quotaRequest.update({
      where: { id: row.id },
      data: { status: 'APPROVED', decidedById: staffId ?? null, decidedAt: new Date(), decisionNote: note ?? null, grantedValue: granted === null ? null : BigInt(granted), expiresAt },
    }),
  );
  await announceDecision(updated);
  return present(updated);
}

export async function rejectRequest(id, { note }, { staffId } = {}) {
  const row = await pending(id);
  if (!String(note ?? '').trim()) throw new ValidationError([{ field: 'note', message: 'Say why, so the customer knows what to do.' }], 'Say why.');
  const updated = await runAsSystem('reject a request', () =>
    prisma.quotaRequest.update({ where: { id: row.id }, data: { status: 'REJECTED', decidedById: staffId ?? null, decidedAt: new Date(), decisionNote: note } }),
  );
  await recordAudit({ action: 'quota_request.rejected', entityType: 'QuotaRequest', entityId: row.id, tenantId: row.tenantId, after: { key: row.key, note } });
  await announceDecision(updated);
  return present(updated);
}

/**
 * Set a workspace's limit directly (staff). Replaces any override of that limit.
 *
 * @param {string} tenantId
 * @param {string} key
 * @param {{ value: number, unlimited?: boolean, expiresAt?: Date|null, reason: string, quotaRequestId?: string }} override
 */
export async function setOverride(tenantId, key, { value, unlimited = false, expiresAt = null, reason, quotaRequestId = null }, { staffId } = {}) {
  if (!limitFor(key)) throw new ValidationError([{ field: 'key', message: 'Unknown limit.' }], 'Unknown limit.');
  const before = await runAsSystem('override before', () => prisma.tenantLimitOverride.findUnique({ where: { tenantId_key: { tenantId, key } } }));
  const row = await runAsSystem('set an override', () =>
    prisma.tenantLimitOverride.upsert({
      where: { tenantId_key: { tenantId, key } },
      create: { tenantId, key, value: BigInt(Math.round(value)), unlimited, expiresAt, reason, approvedById: staffId ?? null, quotaRequestId },
      update: { value: BigInt(Math.round(value)), unlimited, expiresAt, reason, approvedById: staffId ?? null, quotaRequestId },
    }),
  );
  forgetEntitlements(tenantId);
  await recordAudit({
    action: 'limit_override.set',
    entityType: 'TenantLimitOverride',
    entityId: row.id,
    tenantId,
    before: before ? { value: Number(before.value), unlimited: before.unlimited, expiresAt: before.expiresAt } : null,
    after: { key, value: Number(row.value), unlimited, expiresAt, reason },
  });
  return { key, value: Number(row.value), unlimited, expiresAt, reason };
}

export async function removeOverride(tenantId, key, { staffId } = {}) {
  const row = await runAsSystem('override', () => prisma.tenantLimitOverride.findUnique({ where: { tenantId_key: { tenantId, key } } }));
  if (!row) throw new NotFoundError('Override');
  await runAsSystem('remove an override', () => prisma.tenantLimitOverride.delete({ where: { id: row.id } }));
  forgetEntitlements(tenantId);
  await recordAudit({ action: 'limit_override.removed', entityType: 'TenantLimitOverride', entityId: row.id, tenantId, before: { key, value: Number(row.value), unlimited: row.unlimited }, actor: staffId ? { type: 'ADMIN_STAFF', id: staffId } : undefined });
  return { key, removed: true };
}

/** A workspace's limits for staff: plan, overrides and usage together. */
export async function workspaceLimitsForStaff(tenantId) {
  const [entitlements, overrides] = await Promise.all([
    entitlementsWithUsage(tenantId),
    runAsSystem('overrides', () => prisma.tenantLimitOverride.findMany({ where: { tenantId } })),
  ]);
  const byKey = new Map(overrides.map((row) => [row.key, row]));
  return {
    plan: entitlements.plan,
    limits: entitlements.limits.map((limit) => {
      const override = byKey.get(limit.key);
      return {
        ...limit,
        override: override ? { value: Number(override.value), unlimited: override.unlimited, expiresAt: override.expiresAt, reason: override.reason, expired: Boolean(override.expiresAt && override.expiresAt < new Date()) } : null,
      };
    }),
  };
}

/** Overrides past their end date are removed (daily); the plan's limit applies again. */
export async function expireOverrides({ now = new Date() } = {}) {
  const expired = await runAsSystem('expired overrides', () =>
    prisma.tenantLimitOverride.findMany({ where: { expiresAt: { lt: now } }, select: { id: true, tenantId: true, key: true } }),
  );
  for (const row of expired) {
    await runAsSystem('expire an override', () => prisma.tenantLimitOverride.delete({ where: { id: row.id } }));
    forgetEntitlements(row.tenantId);
    await recordAudit({ action: 'limit_override.expired', entityType: 'TenantLimitOverride', entityId: row.id, tenantId: row.tenantId, before: { key: row.key }, actor: { type: 'SYSTEM' } });
  }
  return { expired: expired.length };
}

async function pending(id) {
  const row = await runAsSystem('read a request', () => prisma.quotaRequest.findUnique({ where: { id } }));
  if (!row) throw new NotFoundError('Request');
  if (row.status !== 'PENDING') throw new ConflictError(`This request was already ${row.status.toLowerCase()}.`);
  return row;
}

async function announceDecision(row) {
  await recordAudit({ action: `quota_request.${row.status.toLowerCase()}`, entityType: 'QuotaRequest', entityId: row.id, tenantId: row.tenantId, after: { key: row.key, granted: row.grantedValue === null ? null : Number(row.grantedValue) } });
  await emitEvent(
    'usage.quota_request_decided',
    {
      tenantId: row.tenantId,
      requestId: row.id,
      limitLabel: limitFor(row.key)?.label ?? row.key,
      approved: row.status === 'APPROVED',
      granted: row.grantedValue === null ? null : Number(row.grantedValue),
      note: row.decisionNote,
    },
    { tenantId: row.tenantId },
  ).catch((error) => log.error({ err: error }, 'Could not tell the workspace about a decision'));
}

function present(row) {
  return {
    id: row.id,
    key: row.key,
    limitLabel: limitFor(row.key)?.label ?? row.key,
    unit: limitFor(row.key)?.unit ?? null,
    currentValue: Number(row.currentValue),
    requestedValue: Number(row.requestedValue),
    reason: row.reason,
    status: row.status,
    decidedAt: row.decidedAt,
    decisionNote: row.decisionNote,
    grantedValue: row.grantedValue === null || row.grantedValue === undefined ? null : Number(row.grantedValue),
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}
