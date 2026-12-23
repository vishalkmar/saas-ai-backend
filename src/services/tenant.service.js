import { normaliseFeatures } from '../config/feature-flags.js';
import { NotFoundError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { versionColumns } from './plan.service.js';

/**
 * Reading the customer base — the Admin Customer Directory and the 360° detail
 * view from the wireframe.
 *
 * Every query here is cross-tenant by definition (that is what a directory is),
 * so all of it runs under `runAsSystem` behind an admin role check.
 */

export async function listTenants(query) {
  const where = buildWhere(query);

  const [total, tenants] = await runAsSystem('the customer directory is cross-tenant', () =>
    Promise.all([
      prisma.tenant.count({ where }),
      prisma.tenant.findMany({
        where,
        include: {
          ownerUser: { select: { id: true, email: true, firstName: true, lastName: true } },
          accountManager: { select: { id: true, firstName: true, lastName: true } },
          subscriptions: {
            where: { status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: { plan: { select: { key: true, name: true } } },
          },
        },
        orderBy: { [query.sort]: query.order },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]),
  );

  return {
    data: tenants.map((tenant) => ({
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      // Phase 48.7: signed up on the website, or provisioned from a contract.
      signupSource: tenant.signupSource ?? 'contract',
      contactEmail: tenant.contactEmail,
      industry: tenant.industry,
      activatedAt: tenant.activatedAt,
      createdAt: tenant.createdAt,
      suspendedReason: tenant.suspendedReason,
      dataRetentionUntil: tenant.dataRetentionUntil,
      owner: tenant.ownerUser,
      accountManager: tenant.accountManager,
      subscription: tenant.subscriptions[0]
        ? {
            planKey: tenant.subscriptions[0].plan.key,
            planName: tenant.subscriptions[0].plan.name,
            amountMinor: tenant.subscriptions[0].amountMinor,
            billingCycle: tenant.subscriptions[0].billingCycle,
            status: tenant.subscriptions[0].status,
            currentPeriodEnd: tenant.subscriptions[0].currentPeriodEnd,
          }
        : null,
    })),
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    },
  };
}

function buildWhere(query) {
  /** @type {import('@prisma/client').Prisma.TenantWhereInput} */
  const where = { deletedAt: null };

  if (query.status) where.status = query.status;
  if (query.accountManagerId) where.accountManagerId = query.accountManagerId;
  if (query.source === 'self_serve') where.signupSource = 'self_serve';
  // Under AND: the search below sets its own OR.
  if (query.source === 'contract') where.AND = [{ OR: [{ signupSource: null }, { signupSource: 'contract' }] }];
  if (query.planId) {
    where.subscriptions = {
      some: { planId: query.planId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
    };
  }

  if (query.q) {
    where.OR = [
      { name: { contains: query.q, mode: 'insensitive' } },
      { slug: { contains: query.q, mode: 'insensitive' } },
      { contactEmail: { contains: query.q, mode: 'insensitive' } },
    ];
  }

  return where;
}

/**
 * The 360° view: everything an admin needs to answer a question about one
 * customer without opening five other screens.
 *
 * Counts rather than full lists for the heavy relations — an admin looking at
 * a customer wants to know they have 4,000 conversations, not to receive them.
 */
export async function getTenantDetail(id) {
  const tenant = await runAsSystem('the customer 360 view is cross-tenant', () =>
    prisma.tenant.findFirst({
      where: { id, deletedAt: null },
      include: {
        ownerUser: true,
        accountManager: { select: { id: true, firstName: true, lastName: true, email: true } },
        sourceLead: { select: { id: true, companyName: true, source: true, utmSource: true } },
        users: {
          where: { deletedAt: null },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            status: true,
            lastLoginAt: true,
          },
        },
        agents: { where: { deletedAt: null }, select: { id: true, name: true, status: true } },
        subscriptions: {
          orderBy: { createdAt: 'desc' },
          include: { plan: true, planVersion: { include: { limits: true } } },
        },
        contracts: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            number: true,
            status: true,
            signedAt: true,
            endsAt: true,
            isCustomPricing: true,
          },
        },
        invoices: {
          orderBy: { createdAt: 'desc' },
          take: 12,
          select: {
            id: true,
            number: true,
            status: true,
            totalMinor: true,
            issuedAt: true,
            paidAt: true,
          },
        },
      },
    }),
  );

  if (!tenant) throw new NotFoundError('Tenant');

  const [dataSourceCount, conversationCount, ticketCount, apiKeyCount] = await runAsSystem(
    'count a tenant’s activity for the 360 view',
    () =>
      Promise.all([
        prisma.dataSource.count({ where: { tenantId: id, deletedAt: null, type: { notIn: ['RECORD', 'DATABASE_TABLE'] } } }),
        prisma.conversation.count({ where: { tenantId: id } }),
        prisma.supportTicket.count({ where: { tenantId: id, status: { not: 'CLOSED' } } }),
        prisma.apiKey.count({ where: { tenantId: id, revokedAt: null } }),
      ]),
  );

  const live = tenant.subscriptions.find((s) =>
    ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'].includes(s.status),
  );

  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    legalName: tenant.legalName,
    status: tenant.status,
    contactEmail: tenant.contactEmail,
    contactPhone: tenant.contactPhone,
    website: tenant.website,
    industry: tenant.industry,
    country: tenant.country,
    timezone: tenant.timezone,
    createdAt: tenant.createdAt,
    activatedAt: tenant.activatedAt,
    suspendedAt: tenant.suspendedAt,
    suspendedReason: tenant.suspendedReason,
    churnedAt: tenant.churnedAt,
    dataRetentionUntil: tenant.dataRetentionUntil,

    owner: tenant.ownerUser
      ? {
          id: tenant.ownerUser.id,
          email: tenant.ownerUser.email,
          firstName: tenant.ownerUser.firstName,
          lastName: tenant.ownerUser.lastName,
          status: tenant.ownerUser.status,
          lastLoginAt: tenant.ownerUser.lastLoginAt,
        }
      : null,
    accountManager: tenant.accountManager,
    sourceLead: tenant.sourceLead,

    users: tenant.users,
    agents: tenant.agents,
    contracts: tenant.contracts,
    invoices: tenant.invoices,

    // Entitlements are read through the subscription's own plan version, never
    // the plan's current one — the same rule the gating helper follows.
    subscription: live
      ? {
          id: live.id,
          status: live.status,
          planKey: live.plan.key,
          planName: live.plan.name,
          planVersion: live.planVersion.version,
          amountMinor: live.amountMinor,
          currency: live.currency,
          billingCycle: live.billingCycle,
          currentPeriodStart: live.currentPeriodStart,
          currentPeriodEnd: live.currentPeriodEnd,
          features: normaliseFeatures(live.planVersion.features),
          quotas: versionColumns(live.planVersion).quotas,
        }
      : null,
    subscriptionHistory: tenant.subscriptions.map((s) => ({
      id: s.id,
      planKey: s.plan.key,
      planVersion: s.planVersion.version,
      status: s.status,
      amountMinor: s.amountMinor,
      createdAt: s.createdAt,
      cancelledAt: s.cancelledAt,
    })),

    counts: {
      users: tenant.users.length,
      agents: tenant.agents.length,
      dataSources: dataSourceCount,
      conversations: conversationCount,
      openTickets: ticketCount,
      activeApiKeys: apiKeyCount,
    },
  };
}

/** The audit trail for one customer — who did what to this account, and why. */
export async function getTenantAuditLog(id, { limit = 100 } = {}) {
  const entries = await runAsSystem('read a tenant’s audit trail', () =>
    prisma.auditLog.findMany({
      where: { tenantId: id },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        action: true,
        entityType: true,
        entityId: true,
        actorType: true,
        actorEmail: true,
        reason: true,
        before: true,
        after: true,
        createdAt: true,
      },
    }),
  );

  return entries;
}
