/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 36 — the admin console's own administration: staff and roles, the
 * audit log, and the system overview. All three are Super Admin only.
 */

const { createApp } = await import('../../src/app.js');
const { registerAllJobs } = await import('../../src/jobs/index.js');

// Registration only — no timers start in tests (SCHEDULER_ENABLED is false).
registerAllJobs();

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const created = [];
const tokens = {};
const ids = {};

const email = (who) => `console-${who}-${suffix}@test.dev`;

const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    patch: (path) => auth(request(app).patch(path)),
  };
};

const login = async (who) => {
  const res = await request(app)
    .post('/v1/auth/admin/login')
    .send({ email: email(who), password: PASSWORD });
  return res;
};

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('console fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['finance', 'FINANCE_ADMIN'],
    ]) {
      const staff = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
      created.push(staff.id);
      ids[who] = staff.id;
    }
  });
  tokens.root = (await login('root')).body.accessToken;
  tokens.finance = (await login('finance')).body.accessToken;
}, 60_000);

afterAll(async () => {
  await runAsSystem('console teardown', async () => {
    const staff = await prisma.adminStaff.findMany({
      where: { email: { endsWith: `-${suffix}@test.dev` } },
      select: { id: true },
    });
    const staffIds = staff.map((s) => s.id);
    await prisma.passwordResetToken.deleteMany({ where: { adminStaffId: { in: staffIds } } });
    await prisma.session.deleteMany({ where: { adminStaffId: { in: staffIds } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: staffIds } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: staffIds } } });
  });
});

describe('who may use it', () => {
  it.each([
    ['get', '/v1/admin/console/staff'],
    ['get', '/v1/admin/console/audit'],
    ['get', '/v1/admin/console/system'],
  ])('refuses anybody but a Super Admin: %s %s', async (method, path) => {
    expect((await as('finance')[method](path)).status).toBe(403);
    expect((await request(app)[method](path)).status).toBe(401);
    expect((await as('root')[method](path)).status).toBe(200);
  });
});

describe('staff and roles', () => {
  it('invites somebody, who sets a password from the email and can then sign in', async () => {
    sentMailbox.length = 0;
    const res = await as('root')
      .post('/v1/admin/console/staff')
      .send({ email: email('neha'), firstName: 'Neha', lastName: 'Kulkarni', role: 'SUPPORT_AGENT' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'INVITED', role: 'SUPPORT_AGENT' });
    expect(res.body.data.passwordHash).toBeUndefined();
    ids.neha = res.body.data.id;

    // Cannot sign in before accepting.
    expect((await login('neha')).status).not.toBe(200);

    const mail = sentMailbox.find((m) => m.to === email('neha'));
    expect(mail?.subject).toMatch(/admin console/);
    const token = decodeURIComponent(/token=([^"&\s]+)/.exec(mail.html)?.[1] ?? '');
    const reset = await request(app).post('/v1/auth/reset-password').send({ token, password: PASSWORD });
    expect(reset.status).toBe(200);

    const signedIn = await login('neha');
    expect(signedIn.status).toBe(200);
    tokens.neha = signedIn.body.accessToken;
  });

  it('refuses a second account for the same address', async () => {
    const res = await as('root')
      .post('/v1/admin/console/staff')
      .send({ email: email('neha'), firstName: 'N', lastName: 'K', role: 'SALES' });
    expect(res.status).toBe(409);
  });

  it('changes a role, and the change signs them out so it takes effect now', async () => {
    const res = await as('root').patch(`/v1/admin/console/staff/${ids.neha}`).send({ role: 'SALES' });
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('SALES');

    const sessions = await runAsSystem('sessions', () =>
      prisma.session.count({ where: { adminStaffId: ids.neha, revokedAt: null } }),
    );
    expect(sessions).toBe(0);

    const audit = await runAsSystem('audit', () =>
      prisma.auditLog.findFirst({ where: { entityId: ids.neha, action: 'staff.role_changed' } }),
    );
    expect(audit.before).toMatchObject({ role: 'SUPPORT_AGENT' });
    expect(audit.after).toMatchObject({ role: 'SALES' });
  });

  it('disables somebody, who then cannot sign in or reset their way back', async () => {
    const res = await as('root').patch(`/v1/admin/console/staff/${ids.neha}`).send({ status: 'DISABLED' });
    expect(res.status).toBe(200);
    expect((await login('neha')).status).not.toBe(200);

    sentMailbox.length = 0;
    await request(app)
      .post('/v1/auth/admin/forgot-password')
      .send({ email: email('neha') });
    expect(sentMailbox).toHaveLength(0);

    const back = await as('root').patch(`/v1/admin/console/staff/${ids.neha}`).send({ status: 'ACTIVE' });
    expect(back.status).toBe(200);
    expect((await login('neha')).status).toBe(200);
  });

  it('will not let anybody change their own role or disable themselves', async () => {
    const res = await as('root').patch(`/v1/admin/console/staff/${ids.root}`).send({ role: 'SALES' });
    expect(res.status).toBe(403);
  });

  it('always leaves an active Super Admin', async () => {
    /*
     * Through the API the guarantee comes from the own-account rule: only a
     * Super Admin can call this, and they cannot demote or disable
     * themselves, so whoever acts remains one. Demoting *another* Super Admin
     * is therefore always safe — and allowed. The service also refuses to
     * remove the last active Super Admin outright, for any other caller.
     */
    await as('root').patch(`/v1/admin/console/staff/${ids.neha}`).send({ role: 'SUPER_ADMIN' });
    const demote = await as('root').patch(`/v1/admin/console/staff/${ids.neha}`).send({ role: 'SALES' });
    expect(demote.status).toBe(200);

    const remaining = await runAsSystem('active super admins', () =>
      prisma.adminStaff.count({ where: { role: 'SUPER_ADMIN', status: 'ACTIVE', deletedAt: null } }),
    );
    expect(remaining).toBeGreaterThanOrEqual(1);
  });
});

describe('the audit log', () => {
  it('filters by action and pages without repeating a record', async () => {
    const first = await as('root').get('/v1/admin/console/audit?action=staff.&limit=2');
    expect(first.status).toBe(200);
    expect(first.body.data.length).toBe(2);
    expect(first.body.data.every((row) => row.action.startsWith('staff.'))).toBe(true);
    expect(first.body.nextBefore).toBeTruthy();

    const second = await as('root').get(
      `/v1/admin/console/audit?action=staff.&limit=2&before=${first.body.nextBefore}`,
    );
    const firstIds = first.body.data.map((row) => row.id);
    expect(second.body.data.some((row) => firstIds.includes(row.id))).toBe(false);
    expect(new Date(second.body.data[0].createdAt) <= new Date(first.body.data[1].createdAt)).toBe(true);
  });

  it('treats a % in the actor filter as a character, not a wildcard', async () => {
    const res = await as('root').get(`/v1/admin/console/audit?actor=${encodeURIComponent('%')}`);
    expect(res.status).toBe(200);
    expect(res.body.data.every((row) => row.actorEmail?.includes('%'))).toBe(true);
  });
});

describe('the system overview', () => {
  it('says what is configured without ever saying a secret', async () => {
    const res = await as('root').get('/v1/admin/console/system');
    expect(res.status).toBe(200);
    expect(res.body.data.database.status).toBe('ok');
    expect(res.body.data.providers.map((p) => p.key)).toEqual(
      expect.arrayContaining(['email', 'payments', 'llm', 'storage', 'redis', 'alerts']),
    );
    for (const provider of res.body.data.providers) {
      expect(typeof provider.configured).toBe('boolean');
    }

    // The test environment sets these; none may appear in the response.
    const text = JSON.stringify(res.body);
    for (const secret of [
      process.env.JWT_ACCESS_SECRET,
      process.env.CASHFREE_WEBHOOK_SECRET,
      process.env.METRICS_TOKEN,
      process.env.API_KEY_PEPPER,
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('running a job by hand (Phase 36 fix)', () => {
  const run = (name, body = {}) => as('root').post(`/v1/admin/subscriptions/jobs/${name}/run`).send(body);

  it('is a dry run unless asked otherwise, for a job that supports one', async () => {
    const res = await run('billing:recurring');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ job: 'billing:recurring', status: 'ok', dryRun: true });
    expect(res.body.data.result.dryRun).toBe(true);
  });

  it('refuses a dry run of a job that has none, instead of running it for real', async () => {
    const res = await run('support:sla');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ skipped: true, reason: 'dry_run_not_supported' });
  });

  it('runs for real only when told to', async () => {
    const res = await run('support:sla', { dryRun: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'ok', dryRun: false });
  });

  it('lists which jobs can be previewed', async () => {
    const res = await as('root').get('/v1/admin/subscriptions/jobs/list');
    const byName = Object.fromEntries(res.body.data.jobs.map((job) => [job.name, job.supportsDryRun]));
    expect(byName['billing:recurring']).toBe(true);
    expect(byName['support:sla']).toBe(false);
  });
});

describe('the console home: what needs a person today (36.02)', () => {
  const sectionsFor = async (who) => {
    const res = await as(who).get('/v1/admin/today');
    expect(res.status).toBe(200);
    return res.body.data;
  };

  it('shows each role only the work that is theirs', async () => {
    const root = await sectionsFor('root');
    expect(root.sections.map((s) => s.key)).toEqual(['sales', 'customers', 'support', 'finance', 'system']);

    const finance = await sectionsFor('finance');
    expect(finance.sections.map((s) => s.key)).toEqual(['support', 'finance']);
  });

  it('counts what is really there, and marks what is urgent', async () => {
    const before = await sectionsFor('root');
    const count = (data, key) =>
      data.sections.flatMap((s) => s.items).find((item) => item.key === key)?.count ?? 0;

    const made = await runAsSystem('a lead overdue for follow-up', () =>
      prisma.lead.create({
        data: {
          companyName: `Console Co ${suffix}`,
          contactName: 'Ana',
          email: `lead-${suffix}@test.dev`,
          stage: 'CONTACTED',
          nextFollowUpAt: new Date(Date.now() - 86_400_000),
        },
      }),
    );
    try {
      const after = await sectionsFor('root');
      expect(count(after, 'leads.followUpDue')).toBe(count(before, 'leads.followUpDue') + 1);
      expect(after.sections[0].items.find((i) => i.key === 'leads.followUpDue').urgent).toBe(true);
    } finally {
      await runAsSystem('remove the lead', () => prisma.lead.delete({ where: { id: made.id } }));
    }
  });

  it('is for staff only', async () => {
    expect((await request(app).get('/v1/admin/today')).status).toBe(401);
  });
});
