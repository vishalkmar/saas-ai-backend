import { createHash, randomBytes } from 'node:crypto';

import { isDisposableEmail } from '../config/disposable-domains.js';
import { FREE_PLAN_KEY } from '../config/limits.js';
import { env } from '../config/env.js';
import { hashPassword } from '../lib/crypto.js';
import { AppError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { issueApiKey } from './api-key.service.js';
import { recordAudit } from './audit.service.js';
import { completeTenantSignIn } from './auth.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { emitEvent } from './notification.service.js';
import { OTP_PURPOSE, consumeCode, issueCode, maskEmail } from './one-time-code.service.js';

const log = createLogger('signup');

/**
 * Self-serve sign-up on the Free plan (Phase 48.7).
 *
 * 1. `startSignup` keeps the details (password already hashed) and emails a
 *    six-digit code. The answer is the same whether or not the address already
 *    has a workspace, so the form cannot be used to find out who is a customer;
 *    an existing customer is emailed "sign in instead" and their code never works.
 * 2. `verifySignup` takes the code and, in one transaction, creates the
 *    workspace, its owner (active, with the password they chose), a first agent
 *    and a Free subscription — then signs them in.
 *
 * Workspaces bought through a contract (Enterprise) are provisioned as before.
 */

const PENDING_HOURS = 24;

const ipHash = (ip) => (ip ? createHash('sha256').update(`signup:${ip}`).digest('hex').slice(0, 32) : null);

/**
 * @param {{ firstName: string, lastName: string, company: string, email: string, password: string }} input
 * @param {{ ip?: string }} [meta]
 */
export async function startSignup(input, { ip } = {}) {
  const email = input.email.trim().toLowerCase();
  if (isDisposableEmail(email)) {
    throw new ValidationError(
      [{ field: 'email', message: 'Use your work email. Temporary inboxes cannot be used.' }],
      'Use your work email.',
    );
  }
  await freePlanVersion(); // closed for sign-up if there is no Free plan

  const existing = await runAsSystem('is this email a customer', () =>
    prisma.tenantUser.findFirst({ where: { email, deletedAt: null }, select: { id: true, firstName: true } }),
  );

  const passwordHash = await hashPassword(input.password);
  const pending = await runAsSystem('keep a pending sign-up', () =>
    prisma.pendingSignup.create({
      data: {
        email,
        firstName: input.firstName.trim(),
        lastName: input.lastName.trim(),
        company: input.company.trim(),
        passwordHash,
        blocked: Boolean(existing),
        ipHash: ipHash(ip),
        expiresAt: new Date(Date.now() + PENDING_HOURS * 3_600_000),
      },
    }),
  );

  if (existing) {
    await sendTemplatedEmail({
      templateKey: 'account.signup_existing',
      to: email,
      data: { firstName: existing.firstName ?? '', loginUrl: `${env.APP_PUBLIC_URL}/login` },
      idempotencyKey: `signup-existing:${pending.id}`,
      force: true,
    }).catch((error) => log.error({ err: error }, 'Could not send the existing-account email'));
    return { signupId: pending.id, sentTo: maskEmail(email), expiresInSeconds: env.OTP_TTL_MIN * 60 };
  }

  const sent = await issueCode({
    realm: 'TENANT_USER',
    subjectId: pending.id,
    purpose: OTP_PURPOSE.SIGNUP,
    recipient: { email, firstName: pending.firstName },
  });
  return { signupId: pending.id, sentTo: sent.sentTo, expiresInSeconds: sent.expiresInSeconds };
}

/** Send the code again (the code service enforces the gap and the hourly cap). */
export async function resendSignupCode(signupId) {
  const pending = await livePending(signupId);
  if (pending.blocked) return { sentTo: maskEmail(pending.email), retryAfterSeconds: env.OTP_RESEND_SECONDS };
  const sent = await issueCode({
    realm: 'TENANT_USER',
    subjectId: pending.id,
    purpose: OTP_PURPOSE.SIGNUP,
    recipient: { email: pending.email, firstName: pending.firstName },
  });
  return { sentTo: sent.sentTo, retryAfterSeconds: sent.retryAfterSeconds };
}

/**
 * @param {{ signupId: string, code: string }} input
 * @param {{ ip?: string, userAgent?: string }} [meta]
 */
export async function verifySignup({ signupId, code }, { ip, userAgent } = {}) {
  const pending = await livePending(signupId);
  const accepted =
    !pending.blocked &&
    (await consumeCode({ realm: 'TENANT_USER', subjectId: pending.id, purpose: OTP_PURPOSE.SIGNUP, code }));
  if (!accepted) {
    throw new ValidationError([{ field: 'code', message: 'That code is not right, or it has expired.' }], 'That code is not right.');
  }

  const { plan, version } = await freePlanVersion();
  const slug = await freeSlug(pending.company);
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setUTCMonth(periodEnd.getUTCMonth() + 1);

  const created = await runAsSystem('create a self-serve workspace', () =>
    prisma.$transaction(async (tx) => {
      // Claimed inside the transaction: two clicks on "Verify" make one workspace.
      const claim = await tx.pendingSignup.updateMany({
        where: { id: pending.id, completedAt: null },
        data: { completedAt: now },
      });
      if (claim.count !== 1) throw new AppError({ code: 'CONFLICT', message: 'This sign-up is already complete. Sign in.', status: 409 });

      const tenant = await tx.tenant.create({
        data: {
          slug,
          name: pending.company,
          status: 'ACTIVE',
          contactEmail: pending.email,
          activatedAt: now,
          signupSource: 'self_serve',
        },
      });
      const owner = await tx.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: pending.email,
          firstName: pending.firstName,
          lastName: pending.lastName,
          role: 'OWNER',
          status: 'ACTIVE',
          passwordHash: pending.passwordHash,
        },
      });
      const agent = await tx.agent.create({
        data: {
          tenantId: tenant.id,
          name: `${pending.company} assistant`.slice(0, 80),
          slug: 'default',
          description: 'Your first agent. Train it from the AI Training Studio.',
          status: 'DRAFT',
          isDefault: true,
        },
      });
      await tx.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          planVersionId: version.id,
          status: 'ACTIVE',
          billingCycle: 'MONTHLY',
          currency: plan.currency,
          amountMinor: 0,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
        },
      });
      await tx.tenant.update({ where: { id: tenant.id }, data: { ownerUserId: owner.id } });
      await tx.pendingSignup.update({ where: { id: pending.id }, data: { tenantId: tenant.id } });
      return { tenant, owner, agent };
    }),
  );

  // Keys outside the transaction: a plaintext key must never be shown for a rolled-back row.
  for (const [name, type] of [
    ['Test key', 'TEST'],
    ['Live key', 'LIVE'],
  ]) {
    await runAsSystem('issue starting keys', () =>
      issueApiKey({ tenantId: created.tenant.id, agentId: created.agent.id, name, type, scopes: ['chat', 'read'], createdById: created.owner.id }),
    );
  }

  await recordAudit({
    action: 'tenant.self_signup',
    entityType: 'Tenant',
    entityId: created.tenant.id,
    tenantId: created.tenant.id,
    actor: { type: 'TENANT_USER', id: created.owner.id, email: created.owner.email },
    after: { slug, plan: plan.key },
  });
  await emitEvent(
    'tenant.signed_up',
    { tenantId: created.tenant.id, tenantName: created.tenant.name, planName: plan.name, ownerEmail: created.owner.email },
    { tenantId: created.tenant.id },
  ).catch((error) => log.error({ err: error }, 'Could not announce a sign-up'));
  await sendTemplatedEmail({
    templateKey: 'account.signup_welcome',
    to: created.owner.email,
    tenantId: created.tenant.id,
    data: { firstName: created.owner.firstName, tenantName: created.tenant.name, appUrl: `${env.APP_PUBLIC_URL}/app` },
    idempotencyKey: `signup-welcome:${created.tenant.id}`,
  }).catch((error) => log.error({ err: error }, 'Could not send the welcome email'));

  const owner = await runAsSystem('load the new owner', () =>
    prisma.tenantUser.findUnique({ where: { id: created.owner.id }, include: { tenant: true } }),
  );
  return completeTenantSignIn(owner, { ip, userAgent });
}

/** Pending sign-ups past their day are removed (with the daily cleanup job). */
export async function purgePendingSignups({ now = new Date() } = {}) {
  const { count } = await runAsSystem('purge pending sign-ups', () =>
    prisma.pendingSignup.deleteMany({ where: { expiresAt: { lt: now } } }),
  );
  return { purged: count };
}

async function livePending(signupId) {
  const pending = await runAsSystem('read a pending sign-up', () =>
    prisma.pendingSignup.findUnique({ where: { id: signupId } }),
  );
  if (!pending || pending.completedAt || pending.expiresAt < new Date()) {
    throw new AppError({ code: 'SIGNUP_EXPIRED', message: 'This sign-up has expired. Start again.', status: 410 });
  }
  return pending;
}

async function freePlanVersion() {
  const version = await runAsSystem('find the free plan', () =>
    prisma.planVersion.findFirst({
      where: { isCurrent: true, plan: { key: FREE_PLAN_KEY, isActive: true, deletedAt: null } },
      include: { plan: true },
    }),
  );
  if (!version) {
    throw new AppError({ code: 'SIGNUP_CLOSED', message: 'Sign-up is not open right now. Contact us to get started.', status: 503 });
  }
  return { plan: version.plan, version };
}

async function freeSlug(company) {
  const base =
    company
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'workspace';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const slug = attempt === 0 ? base : `${base}-${randomBytes(2).toString('hex')}`;
    const taken = await runAsSystem('is this slug taken', () => prisma.tenant.findUnique({ where: { slug }, select: { id: true } }));
    if (!taken) return slug;
  }
  return `${base}-${randomBytes(4).toString('hex')}`;
}

