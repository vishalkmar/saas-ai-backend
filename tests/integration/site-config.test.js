import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 41 — the public website's settings.
 *
 * 1. Anyone can read the company, contact, theme and which legal pages exist;
 *    the defaults hold until somebody edits them.
 * 2. Only site:manage may change them; one section at a time keeps the rest.
 * 3. A legal page is served once written, and 404 before.
 * 4. A logo must be the image it says it is; SVG is refused.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const tokens = {};
const made = [];
let saved;

const email = (who) => `site-${who}-${suffix}@test.dev`;
const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    patch: (path) => auth(request(app).patch(path)),
    put: (path) => auth(request(app).put(path)),
    delete: (path) => auth(request(app).delete(path)),
  };
};
// A 1×1 PNG.
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

beforeAll(async () => {
  await syncAdminCatalogue();
  saved = await runAsSystem('keep the current site row', () =>
    prisma.siteConfig.findUnique({ where: { id: 'default' } }),
  );
  await runAsSystem('start from defaults', () => prisma.siteConfig.deleteMany({ where: { id: 'default' } }));
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('site fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['sales', 'SALES'],
    ]) {
      const row = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
      made.push(row.id);
    }
  });
  for (const who of ['root', 'sales']) {
    const res = await request(app)
      .post('/v1/auth/admin/login')
      .send({ login: email(who), password: PASSWORD });
    tokens[who] = res.body.accessToken;
  }
}, 60_000);

afterAll(async () => {
  await runAsSystem('site teardown', async () => {
    await prisma.siteConfig.deleteMany({ where: { id: 'default' } });
    if (saved) await prisma.siteConfig.create({ data: saved });
    await prisma.session.deleteMany({ where: { adminStaffId: { in: made } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: made } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: made } } });
  });
});

describe('the public site', () => {
  it('serves the defaults to anyone, before anything is edited', async () => {
    const res = await request(app).get('/v1/public/site');
    expect(res.status).toBe(200);
    expect(res.body.data.company.name).toBe('Nexatech Innovation');
    expect(res.body.data.contact).toMatchObject({
      email: 'info@nexatechinnovation.in',
      whatsapp: '919540792427',
    });
    expect(res.body.data.legal.privacy).toEqual({ title: 'Privacy Policy', available: false });
    expect(res.body.data.logoUrl).toBeNull();
    expect((await request(app).get('/v1/public/site/legal/privacy')).status).toBe(404);
    expect((await request(app).get('/v1/public/site/legal/nonsense')).status).toBe(422);
  });
});

describe('editing it', () => {
  it('needs site:manage', async () => {
    expect((await as('sales').get('/v1/admin/console/site')).status).toBe(403);
    expect(
      (
        await as('sales')
          .patch('/v1/admin/console/site')
          .send({ theme: { brandColor: '#000000' } })
      ).status,
    ).toBe(403);
  });

  it('saves one section and keeps the rest', async () => {
    const res = await as('root')
      .patch('/v1/admin/console/site')
      .send({ contact: { phone: '+91 11 2222 3333' }, theme: { brandColor: '#0EA5E9' } });
    expect(res.status).toBe(200);
    expect(res.body.data.contact).toMatchObject({
      phone: '+91 11 2222 3333',
      email: 'info@nexatechinnovation.in',
    });
    expect(res.body.data.theme.brandColor).toBe('#0EA5E9');
  });

  it('refuses bad values', async () => {
    const bad = (body) => as('root').patch('/v1/admin/console/site').send(body);
    expect((await bad({ theme: { brandColor: 'blue' } })).status).toBe(422);
    expect((await bad({ contact: { whatsapp: '+91 95407' } })).status).toBe(422);
    expect((await bad({ legal: { cookies: 'x' } })).status).toBe(422);
    expect((await bad({})).status).toBe(422);
  });

  it('publishes a legal page once it is written', async () => {
    await as('root')
      .patch('/v1/admin/console/site')
      .send({ legal: { privacy: '# Privacy\n\nWe keep your data safe.' } });
    const page = await request(app).get('/v1/public/site/legal/privacy');
    expect(page.status).toBe(200);
    expect(page.body.data).toMatchObject({
      title: 'Privacy Policy',
      body: '# Privacy\n\nWe keep your data safe.',
    });
    expect((await request(app).get('/v1/public/site')).body.data.legal.privacy.available).toBe(true);
  });
});

describe('the logo', () => {
  it('takes a real image and serves it publicly', async () => {
    const res = await as('root')
      .put('/v1/admin/console/site/logo')
      .send({ dataUrl: `data:image/png;base64,${PNG}` });
    expect(res.status).toBe(200);
    expect(res.body.data.logoUrl).toMatch(/^\/v1\/public\/site\/logo\?v=\d+$/);
    const logo = await request(app).get('/v1/public/site/logo');
    expect(logo.status).toBe(200);
    expect(logo.headers['content-type']).toBe('image/png');
  });

  it('refuses SVG and a file that is not what it says', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    ).toString('base64');
    expect(
      (
        await as('root')
          .put('/v1/admin/console/site/logo')
          .send({ dataUrl: `data:image/svg+xml;base64,${svg}` })
      ).status,
    ).toBe(422);
    expect(
      (
        await as('root')
          .put('/v1/admin/console/site/logo')
          .send({ dataUrl: `data:image/png;base64,${svg}` })
      ).status,
    ).toBe(422);
  });

  it('can be removed', async () => {
    expect((await as('root').delete('/v1/admin/console/site/logo')).body.data.logoUrl).toBeNull();
    expect((await request(app).get('/v1/public/site/logo')).status).toBe(404);
  });
});
