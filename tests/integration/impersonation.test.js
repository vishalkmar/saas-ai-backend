import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 2, module 2.10 — admin "view as", and the guard rails around it.
 *
 * Impersonation is the single most dangerous capability in the platform: it
 * hands a staff member a customer's identity. These tests assert the four
 * things that make it defensible — restricted to support roles, requires a
 * stated reason, cannot write, and is fully attributed in the audit log.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let superAdmin;
let financeAdmin;
let tenant;
let owner;

const loginAdmin = (email) => request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD });

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('impersonation test fixtures', async () => {
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sam',
        lastName: 'Super',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });
    financeAdmin = await prisma.adminStaff.create({
      data: {
        email: `finance-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Fin',
        lastName: 'Ance',
        role: 'FINANCE_ADMIN',
        status: 'ACTIVE',
      },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `imp-co-${suffix}`,
        name: 'Impersonation Co',
        status: 'ACTIVE',
        contactEmail: `contact-${suffix}@test.dev`,
      },
    });

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Ola',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });

    await prisma.tenant.update({ where: { id: tenant.id }, data: { ownerUserId: owner.id } });
  });
});

afterAll(async () => {
  await runAsSystem('impersonation test teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: tenant?.id } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [superAdmin?.id, financeAdmin?.id].filter(Boolean) } },
    });
  });
});

describe('who may impersonate', () => {
  it('lets a Super Admin view a workspace', async () => {
    const admin = await loginAdmin(superAdmin.email);

    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason: 'Investigating ticket TKT-2026-0001' });

    expect(res.status).toBe(200);
    expect(res.body.readOnly).toBe(true);
    expect(res.body.viewingAs).toMatchObject({ email: owner.email, role: 'OWNER' });
  });

  it('refuses a Finance Admin — no support reason to see a customer’s data', async () => {
    const admin = await loginAdmin(financeAdmin.email);

    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason: 'Just having a look around' });

    expect(res.status).toBe(403);
  });

  it('refuses a tenant user outright', async () => {
    const login = await request(app).post('/v1/auth/login').send({ email: owner.email, password: PASSWORD });

    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({ reason: 'Escalating my own privileges' });

    expect(res.status).toBe(401);
  });

  it('requires a stated reason', async () => {
    const admin = await loginAdmin(superAdmin.email);

    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason: '' });

    expect(res.status).toBe(422);
  });
});

describe('the impersonation session', () => {
  let impersonationToken;

  beforeAll(async () => {
    const admin = await loginAdmin(superAdmin.email);
    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason: 'Reproducing a reported bug in the training studio' });
    impersonationToken = res.body.accessToken;
  });

  it('scopes the caller to the customer’s workspace', async () => {
    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${impersonationToken}`);

    expect(res.status).toBe(200);
    expect(res.body.tenantId).toBe(tenant.id);
    expect(res.body.userId).toBe(owner.id);
  });

  it('announces itself, so the UI can show a banner', async () => {
    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${impersonationToken}`);

    expect(res.body.impersonatedBy).toMatchObject({ id: superAdmin.id, email: superAdmin.email });
  });

  it('can read', async () => {
    const res = await request(app).get('/v1/api-keys').set('Authorization', `Bearer ${impersonationToken}`);

    expect(res.status).toBe(200);
  });

  it('cannot mint an API key for the customer', async () => {
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${impersonationToken}`)
      .send({ name: 'Souvenir', type: 'LIVE', scopes: ['admin'] });

    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/viewing a workspace as an administrator/i);
  });

  it('cannot revoke the customer’s keys', async () => {
    const res = await request(app)
      .delete(`/v1/api-keys/${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${impersonationToken}`);

    expect(res.status).toBe(403);
  });

  it('comes with no refresh token, so it cannot be extended', async () => {
    const admin = await loginAdmin(superAdmin.email);
    const res = await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason: 'Checking the expiry behaviour' });

    expect(res.body.refreshToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('the audit trail', () => {
  it('records the start, with the admin’s real identity and their reason', async () => {
    const admin = await loginAdmin(superAdmin.email);
    const reason = `Audit check ${suffix}`;

    await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason });

    const entry = await runAsSystem('read audit log', () =>
      prisma.auditLog.findFirst({
        where: { action: 'admin.impersonation.started', reason },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(entry).not.toBeNull();
    // The customer must never appear as the actor for something staff did.
    expect(entry.actorId).toBe(superAdmin.id);
    expect(entry.actorEmail).toBe(superAdmin.email);
    expect(entry.tenantId).toBe(tenant.id);
    expect(entry.after).toMatchObject({ impersonatedEmail: owner.email });
  });

  it('records the end of the session too', async () => {
    const admin = await loginAdmin(superAdmin.email);

    await request(app)
      .post(`/v1/admin/tenants/${tenant.id}/impersonate/end`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`)
      .expect(200);

    const entry = await runAsSystem('read audit log', () =>
      prisma.auditLog.findFirst({
        where: { action: 'admin.impersonation.ended', tenantId: tenant.id },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(entry).not.toBeNull();
    expect(entry.actorId).toBe(superAdmin.id);
  });

  it('records failed logins without ever storing the attempted password', async () => {
    await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: superAdmin.email, password: 'definitely-the-wrong-one' });

    const entry = await runAsSystem('read audit log', () =>
      prisma.auditLog.findFirst({
        where: { action: 'auth.login.failed', entityId: superAdmin.id },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(entry).not.toBeNull();
    expect(entry.reason).toBe('bad_password');
    expect(JSON.stringify(entry)).not.toContain('definitely-the-wrong-one');
  });
});
