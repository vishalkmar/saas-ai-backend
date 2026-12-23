import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 12, module 12.10 — the journey a customer actually takes.
 *
 * Sign in, land on the overview, and walk every section of the dashboard: the
 * shell's own request, the overview, search, settings, branding and the team.
 * Each screen is asked for as the customer's browser asks for it, with the
 * customer's own token and nothing else.
 *
 * The properties worth the most attention here are the ones that are silent
 * when wrong: a workspace that answers to a token from another workspace, a
 * plan flag that does not actually gate anything, and a seat limit that counts
 * at the wrong moment.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let plan;
let planVersion;
let tenant;
let owner;
let editor;
let otherTenant;
let otherOwner;
let agent;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('tenant workspace fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `ws-plan-${suffix}`, name: 'Workspace Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 300_000,
        maxAgents: 3,
        maxDataSources: 10,
        maxTeamMembers: 3,
        // Deliberately off: the branding write must fail on the flag alone,
        // with an Owner's token and a valid body.
        features: { api_access: true, custom_branding: false },
      }), include: { limits: true },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `ws-co-${suffix}`,
        name: 'Workspace Co',
        status: 'ACTIVE',
        contactEmail: `ws-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);

    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: planVersion.id,
        status: 'ACTIVE',
        amountMinor: 300_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });

    agent = await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Support Concierge', slug: 'support-concierge' },
    });
    await prisma.dataSource.create({
      data: { tenantId: tenant.id, agentId: agent.id, name: 'Refund policy.pdf', type: 'PDF' },
    });

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `ws-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Omar',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
    editor = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `ws-editor-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Edie',
        lastName: 'Tor',
        role: 'EDITOR',
        status: 'ACTIVE',
      },
    });

    // A second workspace, entirely separate, whose data must never appear.
    otherTenant = await prisma.tenant.create({
      data: {
        slug: `ws-other-${suffix}`,
        name: 'Other Co',
        status: 'ACTIVE',
        contactEmail: `other-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(otherTenant.id);

    const otherAgent = await prisma.agent.create({
      data: { tenantId: otherTenant.id, name: 'Support Concierge', slug: 'support-concierge' },
    });
    await prisma.dataSource.create({
      data: {
        tenantId: otherTenant.id,
        agentId: otherAgent.id,
        name: 'Refund policy.pdf',
        type: 'PDF',
      },
    });

    otherOwner = await prisma.tenantUser.create({
      data: {
        tenantId: otherTenant.id,
        email: `other-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Ola',
        lastName: 'Other',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('tenant workspace teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
});

// -----------------------------------------------------------------------------

describe('the journey: sign in, land, walk every section', () => {
  it('takes a customer from login through all of their screens', async () => {
    const token = await login(owner.email);
    const client = as(token);

    // --- the shell asks who it belongs to -----------------------------------
    const me = await client.get('/v1/tenant/me');
    expect(me.status).toBe(200);
    expect(me.body.data.name).toBe('Workspace Co');
    expect(me.body.data.plan.planName).toBe('Workspace Plan');
    // Entitlements arrive with the identity, so the shell renders its locks on
    // the first paint rather than after a second round trip.
    expect(me.body.data.plan.features.api_access).toBe(true);
    expect(me.body.data.plan.quotas.maxAgents).toBe(3);
    expect(me.body.data.usage.maxAgents).toBe(1);

    // --- Overview ------------------------------------------------------------
    const overview = await client.get('/v1/tenant/overview?days=30');
    expect(overview.status).toBe(200);
    expect(overview.body.data.agents.total).toBe(1);
    expect(overview.body.data.dataSources.total).toBe(1);
    expect(overview.body.data.windowDays).toBe(30);
    // A quota bar needs used, limit and a percentage that cannot divide by zero.
    const agentsQuota = overview.body.data.quotaUsage.find((q) => q.key === 'maxAgents');
    expect(agentsQuota).toMatchObject({ used: 1, limit: 3, unlimited: false });
    expect(agentsQuota.percentUsed).toBeGreaterThan(0);

    // --- Search --------------------------------------------------------------
    const search = await client.get('/v1/tenant/search?q=refund');
    expect(search.status).toBe(200);
    expect(search.body.data.results.map((r) => r.title)).toContain('Refund policy.pdf');
    // Every hit must be somewhere the shell can actually navigate to.
    for (const result of search.body.data.results) expect(result.link).toMatch(/^\/app\//);

    // --- Team ----------------------------------------------------------------
    const team = await client.get('/v1/tenant/team');
    expect(team.status).toBe(200);
    expect(team.body.data.map((m) => m.email).sort()).toEqual([editor.email, owner.email].sort());
    expect(team.body.seats).toMatchObject({ used: 2, limit: 3 });
    // A password hash reaching the browser is a leak whether or not it renders.
    expect(JSON.stringify(team.body)).not.toContain('passwordHash');

    // --- Settings ------------------------------------------------------------
    const profile = await client
      .patch('/v1/tenant/profile')
      .send({ name: 'Workspace Co Pvt Ltd', city: 'Pune' });
    expect(profile.status).toBe(200);
    expect(profile.body.data.name).toBe('Workspace Co Pvt Ltd');
    expect(profile.body.data.address.city).toBe('Pune');

    // The change is what the next screen load sees, not just what the write
    // echoed back.
    const reloaded = await client.get('/v1/tenant/me');
    expect(reloaded.body.data.name).toBe('Workspace Co Pvt Ltd');
  });
});

describe('the workspace answers only to its own token', () => {
  it('serves the other customer their own workspace from the same route', async () => {
    const mine = await as(await login(owner.email)).get('/v1/tenant/me');
    const theirs = await as(await login(otherOwner.email)).get('/v1/tenant/me');

    expect(mine.body.data.id).toBe(tenant.id);
    expect(theirs.body.data.id).toBe(otherTenant.id);
  });

  it('does not surface the other workspace’s identically-named records in search', async () => {
    // Both workspaces have an agent called "Support Concierge" and a file
    // called "Refund policy.pdf" — a leak here would look like a duplicate.
    const res = await as(await login(owner.email)).get('/v1/tenant/search?q=support');

    expect(res.body.data.results.length).toBeGreaterThan(0);
    expect(res.body.data.results.filter((r) => r.title === 'Support Concierge')).toHaveLength(1);
  });

  it('refuses an unauthenticated caller', async () => {
    expect((await request(app).get('/v1/tenant/me')).status).toBe(401);
  });

  it('refuses a token it cannot verify', async () => {
    const res = await request(app).get('/v1/tenant/me').set('Authorization', 'Bearer not-a-token');
    expect(res.status).toBe(401);
  });
});

describe('reading is for everyone, writing is for Owners', () => {
  it('lets an Editor see the shell, the overview and the team', async () => {
    const client = as(await login(editor.email));

    expect((await client.get('/v1/tenant/me')).status).toBe(200);
    expect((await client.get('/v1/tenant/overview')).status).toBe(200);
    expect((await client.get('/v1/tenant/team')).status).toBe(200);
  });

  it('refuses an Editor the company details that appear on invoices', async () => {
    const res = await as(await login(editor.email))
      .patch('/v1/tenant/profile')
      .send({ city: 'Nagpur' });
    expect(res.status).toBe(403);
  });

  it('refuses an Editor the team', async () => {
    const res = await as(await login(editor.email))
      .post('/v1/tenant/team')
      .send({ email: `nope-${suffix}@test.dev`, firstName: 'No', lastName: 'Pe', role: 'EDITOR' });
    expect(res.status).toBe(403);
  });
});

describe('what the customer may not change about themselves', () => {
  it('rejects a slug or a status smuggled into the profile patch', async () => {
    const client = as(await login(owner.email));
    const res = await client.patch('/v1/tenant/profile').send({
      name: 'Still Us',
      slug: 'premium-co',
      status: 'ACTIVE',
      id: otherTenant.id,
    });

    // Rejected outright rather than quietly dropped: a request that thinks it
    // renamed the workspace should be told it did not.
    expect(res.status).toBe(422);

    const after = await client.get('/v1/tenant/me');
    expect(after.body.data.slug).toBe(`ws-co-${suffix}`);
  });
});

describe('the plan flag gates branding, not the role', () => {
  it('refuses branding to an Owner whose plan does not include it', async () => {
    const res = await as(await login(owner.email))
      .patch('/v1/tenant/branding')
      .send({ brandColor: '#112233' });

    expect(res.status).toBe(402);
    expect(res.body.error.message).toMatch(/plan/i);
  });

  it('allows it once the plan includes it', async () => {
    await runAsSystem('grant branding', () =>
      prisma.planVersion.update({
        where: { id: planVersion.id },
        data: { features: { api_access: true, custom_branding: true } },
      }),
    );

    const res = await as(await login(owner.email))
      .patch('/v1/tenant/branding')
      .send({ brandColor: '#112233', logoUrl: 'https://cdn.example.com/logo.png' });

    expect(res.status).toBe(200);
    expect(res.body.data.brandColor).toBe('#112233');
  });

  it('refuses a colour that is not a plain hex value', async () => {
    // It is interpolated into the widget's CSS on the customer's own site.
    const res = await as(await login(owner.email))
      .patch('/v1/tenant/branding')
      .send({ brandColor: 'red; } body { display:none' });

    expect(res.status).toBe(422);
  });
});

describe('the team', () => {
  it('invites somebody, and sends a link to set a password rather than a password', async () => {
    const client = as(await login(owner.email));
    const email = `invitee-${suffix}@test.dev`;

    const res = await client
      .post('/v1/tenant/team')
      .send({ email, firstName: 'Ivy', lastName: 'Tee', role: 'DEVELOPER' });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('INVITED');

    const mail = sentMailbox.find((m) => m.to === email);
    expect(mail).toBeDefined();
    expect(mail.html).toContain('/set-password?token=');
    // Nothing that could be mistaken for a credential travels in the email.
    expect(mail.html).not.toContain(PASSWORD);
  });

  it('refuses the invitation that would exceed the seat limit', async () => {
    // Three seats, three people after the invitation above.
    const res = await as(await login(owner.email))
      .post('/v1/tenant/team')
      .send({ email: `overflow-${suffix}@test.dev`, firstName: 'Ova', lastName: 'Flow', role: 'EDITOR' });

    // Phase 48.5: a plan limit, like every other — 402 with the way out.
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
    // The message names the limit and the way out, rather than "forbidden".
    expect(res.body.error.message).toMatch(/upgrade/i);
  });

  it('refuses to remove the last Owner', async () => {
    const res = await as(await login(owner.email))
      .patch(`/v1/tenant/team/${owner.id}/role`)
      .send({ role: 'EDITOR' });

    // A workspace with no Owner is one nobody can pay for or administer.
    expect(res.status).toBe(409);
  });

  it('cannot touch a member of another workspace', async () => {
    const res = await as(await login(owner.email))
      .patch(`/v1/tenant/team/${otherOwner.id}/role`)
      .send({ role: 'EDITOR' });

    expect(res.status).toBe(404);

    const untouched = await runAsSystem('verify', () =>
      prisma.tenantUser.findUnique({ where: { id: otherOwner.id } }),
    );
    expect(untouched.role).toBe('OWNER');
  });

  it('frees the seat when somebody is removed', async () => {
    const client = as(await login(owner.email));
    const before = (await client.get('/v1/tenant/team')).body.seats.used;

    const removed = await client.delete(`/v1/tenant/team/${editor.id}`);
    expect(removed.status).toBe(204);

    const after = await client.get('/v1/tenant/team');
    expect(after.body.seats.used).toBe(before - 1);
    expect(after.body.data.map((m) => m.email)).not.toContain(editor.email);
  });
});

describe('search behaves at the edges', () => {
  it('asks for two characters rather than returning the whole workspace', async () => {
    const res = await as(await login(owner.email)).get('/v1/tenant/search?q=a');

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ results: [], tooShort: true });
  });

  it('returns an empty list, not an error, when nothing matches', async () => {
    const res = await as(await login(owner.email)).get('/v1/tenant/search?q=zzzznothing');

    expect(res.status).toBe(200);
    expect(res.body.data.results).toEqual([]);
  });

  it('treats a wildcard as text, not as a pattern', async () => {
    // `%` in a LIKE is a match-everything; it must not be one here.
    const res = await as(await login(owner.email)).get('/v1/tenant/search?q=%25%25');

    expect(res.status).toBe(200);
    expect(res.body.data.results).toEqual([]);
  });
});

describe('the setup checklist (Phase 35)', () => {
  const stepsOf = async (client) => {
    const res = await client.get('/v1/tenant/overview');
    expect(res.status).toBe(200);
    return res.body.data.setup;
  };

  it('ticks each step off as the workspace really does it', async () => {
    const client = as(await login(owner.email));

    const before = await stepsOf(client);
    expect(before.steps.map((step) => step.key)).toEqual(['train', 'persona', 'test', 'connect', 'team']);
    expect(before.steps.find((s) => s.key === 'team')).toMatchObject({ optional: true });
    // The fixture's one document is still processing: in progress, not done.
    expect(before.steps.find((s) => s.key === 'train')).toMatchObject({ done: false, inProgress: true });

    const made = {};
    await runAsSystem('do the setup', async () => {
      await prisma.dataSource.updateMany({ where: { tenantId: tenant.id }, data: { status: 'INDEXED' } });
      made.persona = await prisma.systemPromptConfig.create({
        data: {
          tenantId: tenant.id,
          agentId: agent.id,
          version: 99,
          isPublished: true,
          personaName: 'Nina',
          systemPrompt: 'You are Nina.',
        },
      });
      made.conversation = await prisma.conversation.create({
        data: { tenantId: tenant.id, agentId: agent.id, channel: 'PLAYGROUND' },
      });
      made.integration = await prisma.integration.create({
        data: { tenantId: tenant.id, type: 'WHATSAPP', name: 'WhatsApp', status: 'CONNECTED' },
      });
    });

    try {
      const after = await stepsOf(client);
      const done = Object.fromEntries(after.steps.map((step) => [step.key, step.done]));
      expect(done).toMatchObject({ train: true, persona: true, test: true, connect: true });
      expect(after).toMatchObject({ completed: 4, total: 4, complete: true });
    } finally {
      await runAsSystem('undo the setup', async () => {
        await prisma.integration.delete({ where: { id: made.integration.id } });
        await prisma.conversation.delete({ where: { id: made.conversation.id } });
        await prisma.systemPromptConfig.delete({ where: { id: made.persona.id } });
        await prisma.dataSource.updateMany({ where: { tenantId: tenant.id }, data: { status: 'UPLOADED' } });
      });
    }
  });

  it('counts only this workspace', async () => {
    // The other tenant is fully live; this one must not borrow its progress.
    await runAsSystem('other tenant goes live', () =>
      prisma.integration.create({
        data: { tenantId: otherTenant.id, type: 'EMAIL', name: 'Email', status: 'CONNECTED' },
      }),
    );
    const setup = await stepsOf(as(await login(owner.email)));
    expect(setup.steps.find((s) => s.key === 'connect').done).toBe(false);
    expect(setup.complete).toBe(false);
  });
});
