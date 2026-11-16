import { setTimeout as sleep } from 'node:timers/promises';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 30, module 30.10 — admin actions that had no audit trail now have one.
 *
 * The coverage review found manual job runs (raising invoices, dunning, the
 * retention sweep that deletes churned data), notification routing and email
 * suppressions writing nothing. These are audited at the route now; this file
 * proves an entry is written, says who did it, and is not written for an
 * attempt that was refused.
 */

const { createApp } = await import('../../src/app.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const staff = {};
const tokens = {};

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('audit staff', async () => {
    for (const role of ['SUPER_ADMIN', 'SALES']) {
      staff[role] = await prisma.adminStaff.create({
        data: {
          email: `audit-${role.toLowerCase()}-${suffix}@test.dev`,
          passwordHash,
          firstName: 'A',
          lastName: role,
          role,
          status: 'ACTIVE',
        },
      });
    }
  });

  for (const role of ['SUPER_ADMIN', 'SALES']) {
    const res = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: staff[role].email, password: PASSWORD });
    tokens[role] = res.body.accessToken;
  }
}, 60_000);

afterAll(async () => {
  await runAsSystem('audit teardown', async () => {
    await prisma.auditLog.deleteMany({
      where: { actorEmail: { in: Object.values(staff).map((s) => s.email) } },
    });
    await prisma.adminStaff.deleteMany({ where: { id: { in: Object.values(staff).map((s) => s.id) } } });
  });
});

/** The response is sent before the `finish` listener writes; give it a moment. */
async function entries(action, email) {
  for (let i = 0; i < 20; i += 1) {
    const rows = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { action, actorEmail: email } }),
    );
    if (rows.length > 0) return rows;
    await sleep(25);
  }
  return [];
}

describe('admin actions without a service of their own', () => {
  it('audits a billing job run by hand, naming the job and the person', async () => {
    const res = await request(app)
      .post('/v1/admin/billing/jobs/mark-overdue')
      .set('Authorization', `Bearer ${tokens.SUPER_ADMIN}`)
      .send({});
    expect(res.status).toBeLessThan(300);

    const [entry] = await entries('job.run_manually', staff.SUPER_ADMIN.email);
    expect(entry).toMatchObject({
      entityType: 'Job',
      entityId: 'mark-overdue',
      actorType: 'ADMIN_STAFF',
      actorId: staff.SUPER_ADMIN.id,
    });
  });

  it('audits suppressing an address', async () => {
    const email = `suppressed-${suffix}@test.dev`;
    const res = await request(app)
      .post('/v1/admin/emails/suppressions')
      .set('Authorization', `Bearer ${tokens.SUPER_ADMIN}`)
      .send({ email, category: 'all', reason: 'manual', note: 'Asked by phone' });
    expect(res.status).toBeLessThan(300);

    const [entry] = await entries('email.suppression_added', staff.SUPER_ADMIN.email);
    expect(entry.entityId).toBe(email);

    await runAsSystem('cleanup suppression', () =>
      prisma.emailSuppression.deleteMany({ where: { email } }),
    ).catch(() => {});
  });

  it('writes nothing for an attempt that was refused', async () => {
    const res = await request(app)
      .post('/v1/admin/billing/jobs/recurring-billing')
      .set('Authorization', `Bearer ${tokens.SALES}`)
      .send({});
    expect(res.status).toBe(403);

    await sleep(100);
    const rows = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { action: 'job.run_manually', actorEmail: staff.SALES.email } }),
    );
    expect(rows).toEqual([]);
  });
});
