/**
 * Seed data for local and staging environments (Phase 1 module 1.10).
 *
 * Idempotent: every write is an upsert keyed on a natural key, so running it
 * repeatedly converges rather than duplicating. Safe to run after any migration.
 *
 *   npm run db:seed
 *
 * It refuses to run against production — seeded demo tenants in a live database
 * would pollute revenue metrics and, worse, ship known credentials.
 */
import { randomBytes, scryptSync } from 'node:crypto';

import { PrismaClient } from '@prisma/client';

/**
 * Deliberately the *raw* client, not src/lib/prisma.js: the seed writes across
 * every tenant and has no request context, which the isolation extension would
 * (correctly) reject. Application code must never import PrismaClient directly.
 */
const prisma = new PrismaClient();

const SEED_PASSWORD = process.env.SEED_PASSWORD ?? 'ChangeMe!123';

/**
 * Phase 2 owns password hashing and will standardise on argon2. Until it lands,
 * seeded accounts use scrypt in a self-describing format so the Phase 2
 * verifier can recognise them and transparently rehash on first login.
 * @param {string} password
 */
function hashPassword(password) {
  const N = 16384;
  const r = 8;
  const p = 1;
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

const rupees = (amount) => Math.round(amount * 100);

// -----------------------------------------------------------------------------
// Permissions & roles
// -----------------------------------------------------------------------------

const PERMISSIONS = [
  ['leads.read', 'sales'],
  ['leads.write', 'sales'],
  ['contracts.read', 'sales'],
  ['contracts.write', 'sales'],
  ['tenants.read', 'customers'],
  ['tenants.activate', 'customers'],
  ['tenants.suspend', 'customers'],
  ['plans.read', 'billing'],
  ['plans.write', 'billing'],
  ['invoices.read', 'billing'],
  ['refunds.write', 'billing'],
  ['revenue.read', 'billing'],
  ['tickets.read', 'support'],
  ['tickets.write', 'support'],
  ['staff.manage', 'platform'],
  ['settings.manage', 'platform'],
  ['audit.read', 'platform'],
  ['agents.read', 'tenant'],
  ['agents.write', 'tenant'],
  ['training.write', 'tenant'],
  ['integrations.write', 'tenant'],
  ['apikeys.manage', 'tenant'],
  ['billing.manage', 'tenant'],
  ['team.manage', 'tenant'],
];

const ROLES = [
  { key: 'super_admin', name: 'Super Admin', side: 'ADMIN', permissions: '*' },
  {
    key: 'finance_admin',
    name: 'Finance Admin',
    side: 'ADMIN',
    permissions: ['invoices.read', 'refunds.write', 'revenue.read', 'plans.read', 'tenants.read'],
  },
  {
    key: 'support_agent',
    name: 'Support Agent',
    side: 'ADMIN',
    permissions: ['tickets.read', 'tickets.write', 'tenants.read'],
  },
  {
    key: 'sales',
    name: 'Sales',
    side: 'ADMIN',
    permissions: ['leads.read', 'leads.write', 'contracts.read', 'contracts.write', 'plans.read'],
  },
  {
    key: 'tenant_owner',
    name: 'Tenant Owner',
    side: 'TENANT',
    permissions: [
      'agents.read',
      'agents.write',
      'training.write',
      'integrations.write',
      'apikeys.manage',
      'billing.manage',
      'team.manage',
    ],
  },
  {
    key: 'tenant_editor',
    name: 'Tenant Editor',
    side: 'TENANT',
    permissions: ['agents.read', 'agents.write', 'training.write'],
  },
  {
    key: 'tenant_developer',
    name: 'Tenant Developer',
    side: 'TENANT',
    permissions: ['agents.read', 'integrations.write', 'apikeys.manage'],
  },
];

// -----------------------------------------------------------------------------
// Plans — the feature-flag keys here must match docs/feature-flags.md
// -----------------------------------------------------------------------------

const PLANS = [
  {
    key: 'starter',
    name: 'Starter',
    description: 'One agent, website chat widget, document training.',
    sortOrder: 1,
    version: {
      monthlyPriceMinor: rupees(14_999),
      yearlyPriceMinor: rupees(149_990),
      setupFeeMinor: rupees(49_999),
      trialDays: 0,
      maxAgents: 1,
      maxDataSources: 50,
      maxTeamMembers: 3,
      monthlyMessageQuota: 5_000,
      monthlyCallMinutes: 0,
      storageMbQuota: 2_048,
      monthlyReportQuota: 20,
      overagePer1kMessagesMinor: rupees(499),
      overagePerCallMinuteMinor: 0,
      features: {
        website_widget: true,
        api_access: true,
        whatsapp: false,
        email_channel: false,
        voice_calls: false,
        custom_database: false,
        ssh_access: false,
        reports_pdf: true,
        reports_excel: false,
        reports_ppt: false,
        hybrid_search: false,
        custom_branding: false,
        priority_support: false,
      },
    },
  },
  {
    key: 'growth',
    name: 'Growth',
    description: 'Multiple agents, WhatsApp + email channels, full reporting.',
    sortOrder: 2,
    version: {
      monthlyPriceMinor: rupees(39_999),
      yearlyPriceMinor: rupees(399_990),
      setupFeeMinor: rupees(99_999),
      trialDays: 0,
      maxAgents: 5,
      maxDataSources: 500,
      maxTeamMembers: 10,
      monthlyMessageQuota: 25_000,
      monthlyCallMinutes: 500,
      storageMbQuota: 10_240,
      monthlyReportQuota: 200,
      overagePer1kMessagesMinor: rupees(399),
      overagePerCallMinuteMinor: rupees(9),
      features: {
        website_widget: true,
        api_access: true,
        whatsapp: true,
        email_channel: true,
        voice_calls: true,
        custom_database: false,
        ssh_access: false,
        reports_pdf: true,
        reports_excel: true,
        reports_ppt: true,
        hybrid_search: true,
        custom_branding: true,
        priority_support: false,
      },
    },
  },
  {
    key: 'enterprise',
    name: 'Enterprise',
    description: 'Custom contract: unlimited agents, live database access, SSH.',
    sortOrder: 3,
    isEnterprise: true,
    isPublic: false,
    version: {
      monthlyPriceMinor: 0,
      yearlyPriceMinor: 0,
      setupFeeMinor: 0,
      trialDays: 0,
      maxAgents: 100,
      maxDataSources: 100_000,
      maxTeamMembers: 100,
      monthlyMessageQuota: 500_000,
      monthlyCallMinutes: 20_000,
      storageMbQuota: 512_000,
      monthlyReportQuota: 5_000,
      overagePer1kMessagesMinor: rupees(299),
      overagePerCallMinuteMinor: rupees(7),
      features: {
        website_widget: true,
        api_access: true,
        whatsapp: true,
        email_channel: true,
        voice_calls: true,
        custom_database: true,
        ssh_access: true,
        reports_pdf: true,
        reports_excel: true,
        reports_ppt: true,
        hybrid_search: true,
        custom_branding: true,
        priority_support: true,
      },
    },
  },
];

// -----------------------------------------------------------------------------

async function seedPermissionsAndRoles() {
  for (const [key, group] of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { key },
      update: { group },
      create: { key, group },
    });
  }

  const allPermissions = await prisma.permission.findMany();
  const byKey = new Map(allPermissions.map((p) => [p.key, p]));

  for (const role of ROLES) {
    const record = await prisma.role.upsert({
      where: { side_key: { side: role.side, key: role.key } },
      update: { name: role.name },
      create: { key: role.key, name: role.name, side: role.side, isSystem: true },
    });

    const keys = role.permissions === '*' ? [...byKey.keys()] : role.permissions;
    for (const permissionKey of keys) {
      const permission = byKey.get(permissionKey);
      if (!permission) continue;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: record.id, permissionId: permission.id } },
        update: {},
        create: { roleId: record.id, permissionId: permission.id },
      });
    }
  }

  console.log(`  ✓ ${PERMISSIONS.length} permissions, ${ROLES.length} roles`);
}

async function seedAdminStaff() {
  const staff = [
    [
      process.env.SEED_ADMIN_EMAIL ?? 'owner@platform.test',
      process.env.SEED_ADMIN_FIRST_NAME ?? 'Asha',
      process.env.SEED_ADMIN_LAST_NAME ?? 'Menon',
      'SUPER_ADMIN',
    ],
    ['finance@platform.test', 'Rahul', 'Iyer', 'FINANCE_ADMIN'],
    ['support@platform.test', 'Neha', 'Kulkarni', 'SUPPORT_AGENT'],
    ['sales@platform.test', 'Vikram', 'Rao', 'SALES'],
  ];

  const created = [];
  for (const [email, firstName, lastName, role] of staff) {
    created.push(
      await prisma.adminStaff.upsert({
        where: { email },
        update: { role, status: 'ACTIVE', passwordHash: hashPassword(SEED_PASSWORD) },
        create: {
          email,
          firstName,
          lastName,
          role,
          status: 'ACTIVE',
          passwordHash: hashPassword(SEED_PASSWORD),
        },
      }),
    );
  }

  console.log(`  ✓ ${created.length} admin staff (password: ${SEED_PASSWORD})`);
  return Object.fromEntries(created.map((s) => [s.role, s]));
}

async function seedPlans() {
  const result = {};
  for (const plan of PLANS) {
    const record = await prisma.plan.upsert({
      where: { key: plan.key },
      update: { name: plan.name, description: plan.description, sortOrder: plan.sortOrder },
      create: {
        key: plan.key,
        name: plan.name,
        description: plan.description,
        sortOrder: plan.sortOrder,
        isEnterprise: plan.isEnterprise ?? false,
        isPublic: plan.isPublic ?? true,
      },
    });

    const version = await prisma.planVersion.upsert({
      where: { planId_version: { planId: record.id, version: 1 } },
      update: plan.version,
      create: { planId: record.id, version: 1, isCurrent: true, ...plan.version },
    });

    result[plan.key] = { plan: record, version };
  }

  console.log(`  ✓ ${PLANS.length} plans with v1 pricing`);
  return result;
}

async function seedLeads(staff, plans) {
  const leads = [
    ['Northwind Logistics', 'Priya Sharma', 'priya@northwind.test', 'NEW', 'growth'],
    ['Corex Diagnostics', 'Imran Qureshi', 'imran@corex.test', 'CONTACTED', 'starter'],
    ['Bluepeak Realty', 'Sanjay Menon', 'sanjay@bluepeak.test', 'CONTRACT_SENT', 'growth'],
  ];

  for (const [companyName, contactName, email, stage, planKey] of leads) {
    const existing = await prisma.lead.findFirst({ where: { email } });
    if (existing) continue;

    await prisma.lead.create({
      data: {
        companyName,
        contactName,
        email,
        stage,
        source: 'marketing_site',
        utmSource: 'google',
        utmMedium: 'cpc',
        ownerId: staff.SALES.id,
        interestedPlanId: plans[planKey].plan.id,
        activities: {
          create: { type: 'lead.created', toStage: 'NEW', actorType: 'SYSTEM' },
        },
      },
    });
  }

  console.log(`  ✓ ${leads.length} demo leads across the pipeline`);
}

/** A fully-activated demo tenant, so every downstream screen has real data. */
async function seedDemoTenant(staff, plans) {
  const slug = 'acme-retail';
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  const tenant = await prisma.tenant.upsert({
    where: { slug },
    update: { status: 'ACTIVE' },
    create: {
      slug,
      name: 'Acme Retail',
      legalName: 'Acme Retail Private Limited',
      status: 'ACTIVE',
      contactEmail: 'ops@acmeretail.test',
      contactPhone: '+91 98200 00000',
      website: 'https://acmeretail.test',
      industry: 'Retail',
      city: 'Mumbai',
      state: 'Maharashtra',
      country: 'IN',
      brandColor: '#4f46e5',
      accountManagerId: staff.SALES.id,
      activatedAt: now,
      activatedById: staff.SUPER_ADMIN.id,
    },
  });

  const users = [
    [
      process.env.SEED_OWNER_EMAIL ?? 'owner@acmeretail.test',
      process.env.SEED_OWNER_FIRST_NAME ?? 'Meera',
      process.env.SEED_OWNER_LAST_NAME ?? 'Nair',
      'OWNER',
    ],
    ['editor@acmeretail.test', 'Arjun', 'Desai', 'EDITOR'],
    ['dev@acmeretail.test', 'Kabir', 'Shah', 'DEVELOPER'],
  ];

  let owner = null;
  for (const [email, firstName, lastName, role] of users) {
    const user = await prisma.tenantUser.upsert({
      where: { tenantId_email: { tenantId: tenant.id, email } },
      update: { role, status: 'ACTIVE', passwordHash: hashPassword(SEED_PASSWORD) },
      create: {
        tenantId: tenant.id,
        email,
        firstName,
        lastName,
        role,
        status: 'ACTIVE',
        acceptedAt: now,
        passwordHash: hashPassword(SEED_PASSWORD),
      },
    });
    if (role === 'OWNER') owner = user;
  }

  await prisma.tenant.update({ where: { id: tenant.id }, data: { ownerUserId: owner.id } });

  const agent = await prisma.agent.upsert({
    where: { tenantId_slug: { tenantId: tenant.id, slug: 'support-bot' } },
    update: {},
    create: {
      tenantId: tenant.id,
      name: 'Acme Support Assistant',
      slug: 'support-bot',
      description: 'Answers order, returns and warranty questions from the Acme handbook.',
      status: 'LIVE',
      isDefault: true,
      lastTrainedAt: now,
    },
  });

  await prisma.systemPromptConfig.upsert({
    where: { agentId_version: { agentId: agent.id, version: 1 } },
    update: {},
    create: {
      agentId: agent.id,
      tenantId: tenant.id,
      version: 1,
      personaName: 'Acme Assistant',
      tone: 'friendly, concise, never pushy',
      systemPrompt:
        'You are the customer support assistant for Acme Retail. Answer only from the ' +
        'provided knowledge base. If the answer is not there, say so and offer to hand ' +
        'over to a human. Never invent an order status, price or policy.',
      restrictedTopics: ['competitor pricing', 'legal advice', 'medical advice'],
      languages: ['en', 'hi'],
      isPublished: true,
      createdById: owner.id,
    },
  });

  const sources = [
    ['Acme Returns Policy 2026.pdf', 'PDF', 'INDEXED', 42],
    ['Product Catalogue Q3.xlsx', 'XLSX', 'INDEXED', 310],
    ['Warranty Terms.docx', 'DOCX', 'INDEXED', 18],
    ['https://acmeretail.test/help', 'WEBPAGE', 'EMBEDDING', 0],
  ];

  for (const [name, type, status, chunkCount] of sources) {
    const existing = await prisma.dataSource.findFirst({ where: { tenantId: tenant.id, name } });
    if (existing) continue;
    await prisma.dataSource.create({
      data: {
        tenantId: tenant.id,
        agentId: agent.id,
        name,
        type,
        status,
        chunkCount,
        tokenCount: chunkCount * 180,
        sizeBytes: chunkCount * 4_096,
        uploadedById: owner.id,
        lastIngestedAt: status === 'INDEXED' ? now : null,
        sourceUrl: type === 'WEBPAGE' ? name : null,
      },
    });
  }

  const { plan, version } = plans.growth;

  const existingSubscription = await prisma.subscription.findFirst({ where: { tenantId: tenant.id } });
  const subscription =
    existingSubscription ??
    (await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        billingCycle: 'MONTHLY',
        amountMinor: version.monthlyPriceMinor,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
      },
    }));

  const invoiceNumber = 'INV-2026-0001';
  const invoice = await prisma.invoice.upsert({
    where: { number: invoiceNumber },
    update: {},
    create: {
      number: invoiceNumber,
      tenantId: tenant.id,
      subscriptionId: subscription.id,
      type: 'SUBSCRIPTION',
      status: 'PAID',
      subtotalMinor: version.monthlyPriceMinor,
      taxMinor: Math.round(version.monthlyPriceMinor * 0.18),
      taxRateBps: 1800,
      totalMinor: Math.round(version.monthlyPriceMinor * 1.18),
      amountPaidMinor: Math.round(version.monthlyPriceMinor * 1.18),
      issuedAt: now,
      dueAt: now,
      paidAt: now,
      periodStart: now,
      periodEnd,
      lineItems: {
        create: {
          description: 'Growth plan — monthly subscription',
          quantity: 1,
          unitAmountMinor: version.monthlyPriceMinor,
          amountMinor: version.monthlyPriceMinor,
        },
      },
    },
  });

  const existingPayment = await prisma.payment.findFirst({ where: { invoiceId: invoice.id } });
  if (!existingPayment) {
    await prisma.payment.create({
      data: {
        tenantId: tenant.id,
        invoiceId: invoice.id,
        status: 'SUCCESS',
        amountMinor: invoice.totalMinor,
        gateway: 'cashfree',
        method: 'upi',
        gatewayOrderId: 'order_seed_0001',
        gatewayPaymentId: 'pay_seed_0001',
        processedAt: now,
      },
    });
  }

  const existingConversation = await prisma.conversation.findFirst({
    where: { tenantId: tenant.id, externalId: 'seed-conv-1' },
  });
  if (!existingConversation) {
    await prisma.conversation.create({
      data: {
        tenantId: tenant.id,
        agentId: agent.id,
        channel: 'WEB_WIDGET',
        externalId: 'seed-conv-1',
        status: 'CLOSED',
        endUserIdentifier: 'visitor-8812',
        messageCount: 2,
        rating: 5,
        endedAt: now,
        messages: {
          create: [
            { tenantId: tenant.id, role: 'USER', content: 'How long do I have to return a jacket?' },
            {
              tenantId: tenant.id,
              role: 'ASSISTANT',
              content:
                'You can return any unworn item within 30 days of delivery, with tags attached. ' +
                'Refunds are processed to the original payment method within 5–7 business days.',
              model: 'seed',
              tokensIn: 412,
              tokensOut: 58,
              latencyMs: 940,
              feedback: 'POSITIVE',
            },
          ],
        },
      },
    });
  }

  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  for (const [metric, quantity, costMinor] of [
    ['MESSAGES', 2, 0],
    ['TOKENS_IN', 412, 4],
    ['TOKENS_OUT', 58, 2],
  ]) {
    await prisma.usageRollup.upsert({
      where: { tenantId_periodDate_metric: { tenantId: tenant.id, periodDate: today, metric } },
      update: { quantity, costMinor },
      create: { tenantId: tenant.id, periodDate: today, metric, quantity, costMinor },
    });
  }

  const ticketNumber = 'TKT-2026-0001';
  await prisma.supportTicket.upsert({
    where: { number: ticketNumber },
    update: {},
    create: {
      number: ticketNumber,
      tenantId: tenant.id,
      raisedByUserId: owner.id,
      assignedToId: staff.SUPPORT_AGENT.id,
      subject: 'WhatsApp number not verifying',
      description: 'We added the WABA ID but the connector still shows Pending Verification.',
      priority: 'HIGH',
      status: 'IN_PROGRESS',
      messages: {
        create: {
          authorType: 'TENANT_USER',
          authorId: owner.id,
          body: 'We added the WABA ID but the connector still shows Pending Verification.',
        },
      },
    },
  });

  console.log(`  ✓ demo tenant "${tenant.name}" (${slug}) — 3 users, 1 agent, 4 sources, 1 paid invoice`);
}

/**
 * The default agreement template (Phase 4).
 *
 * Uses the restricted markdown subset the PDF renderer understands — see
 * docs/contracts.md. `{{VARIABLES}}` are substituted per contract, and the
 * commercial terms are rendered from structured data rather than written into
 * the prose, so a negotiated price cannot disagree with the table.
 *
 * This is a working default, not legal advice: replace the clauses with wording
 * your own counsel has approved before sending one to a real customer.
 */
const CONTRACT_TEMPLATE = `# Master Services Agreement

This Agreement is made between the Provider and **{{CUSTOMER_NAME}}** (the "Customer"),
effective from {{START_DATE}}.

## 1. Services

The Provider will configure, train and host one or more AI agents for the Customer on the
**{{PLAN_NAME}}** plan, as described in the Provider's published documentation.

The Customer's agents are trained solely on material the Customer supplies, and the Customer's
knowledge base is kept logically isolated from that of every other customer.

## 2. Term

This Agreement runs for {{TERM_MONTHS}} months from {{START_DATE}}, ending on {{END_DATE}}.
Unless either party gives thirty (30) days written notice before the end date, it renews for a
further equivalent term.

## 3. Fees and payment

Fees are set out in the Commercial terms below. The one-time setup fee is payable on signature and
covers initial training, integration and account provisioning. Subscription fees are billed
{{BILLING_CYCLE}} in advance. Usage beyond the included allowance is billed in arrears at the
published overage rate.

All amounts are exclusive of applicable taxes.

## 4. Customer data

The Customer retains all rights in the material it uploads. The Provider processes that material
only to operate the Service for the Customer, and does not use it to train models offered to any
other party.

On termination the Customer may export its data, after which the Provider deletes it in accordance
with its published retention policy.

## 5. Availability and support

The Provider will use commercially reasonable efforts to keep the Service available, and will
provide support at the level included in the {{PLAN_NAME}} plan.

## 6. Confidentiality

Each party will keep the other's confidential information in confidence and use it only to perform
this Agreement.

## 7. Limitation of liability

Neither party is liable for indirect or consequential loss. Each party's total liability under this
Agreement is limited to the fees paid in the twelve months preceding the claim.

## 8. Termination

Either party may terminate for material breach that is not remedied within thirty (30) days of
written notice. Fees already incurred remain payable.

## 9. Acceptance

By signing below, {{CONTACT_NAME}} confirms they are authorised to enter into this Agreement on
behalf of {{CUSTOMER_NAME}}, and accepts the terms set out above.

This offer is open for acceptance until {{EXPIRY_DATE}}.`;

async function seedContractTemplate() {
  const existing = await prisma.contractTemplate.findFirst({ where: { key: 'standard-msa' } });
  if (existing) {
    console.log('  ✓ contract template already present');
    return;
  }

  await prisma.contractTemplate.create({
    data: {
      key: 'standard-msa',
      version: 1,
      name: 'Master Services Agreement',
      bodyMarkdown: CONTRACT_TEMPLATE,
      isActive: true,
      variables: {
        CUSTOMER_NAME: 'Customer company name',
        CONTACT_NAME: 'Name of the person signing',
        PLAN_NAME: 'Plan the contract is for',
        TERM_MONTHS: 'Contract length in months',
        BILLING_CYCLE: '"monthly" or "annually"',
        START_DATE: 'Term start date',
        END_DATE: 'Term end date',
        EXPIRY_DATE: 'Last date the offer can be accepted',
      },
    },
  });

  console.log('  ✓ default contract template (standard-msa v1)');
}

/**
 * Write the code registry into `EmailTemplate`, so an admin has something to
 * edit on the Template Manager screen.
 *
 * Idempotent — a key that already has a stored version is left alone, so
 * re-seeding never overwrites somebody's edit.
 */
async function seedEmailTemplates() {
  const { seedTemplates } = await import('../src/services/email-template.service.js');
  const { created, total } = await seedTemplates();
  console.log(`  ✓ email templates (${created} created, ${total} total)`);
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed a production database.');
  }

  console.log('\nSeeding database…\n');
  await seedPermissionsAndRoles();
  const staff = await seedAdminStaff();
  const plans = await seedPlans();
  await seedContractTemplate();
  await seedEmailTemplates();
  await seedLeads(staff, plans);
  await seedDemoTenant(staff, plans);
  console.log('\nDone.\n');
}

main()
  .catch((error) => {
    console.error('\nSeed failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
