import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 2, modules 2.05 / 2.06 / 2.09 — API-key auth, scopes and domain lock.
 *
 * The threat model these cover:
 *   - a key leaked from the database (only a hash is stored)
 *   - a key used beyond what it was issued for (scopes)
 *   - a public widget key lifted from someone's page source (domain lock)
 *   - a key belonging to a suspended customer (tenant status re-checked)
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let tenantA;
let tenantB;
let ownerA;
let devA;

async function login(email) {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  return res.body.accessToken;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('api key test fixtures', async () => {
    tenantA = await prisma.tenant.create({
      data: {
        slug: `keyco-a-${suffix}`,
        name: 'Key Co A',
        status: 'ACTIVE',
        contactEmail: `a-${suffix}@test.dev`,
      },
    });
    tenantB = await prisma.tenant.create({
      data: {
        slug: `keyco-b-${suffix}`,
        name: 'Key Co B',
        status: 'ACTIVE',
        contactEmail: `b-${suffix}@test.dev`,
      },
    });

    ownerA = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `owner-a-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Omar',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
    devA = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `dev-a-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Dev',
        lastName: 'Eloper',
        role: 'DEVELOPER',
        status: 'ACTIVE',
      },
    });
    await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `editor-a-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Edie',
        lastName: 'Tor',
        role: 'EDITOR',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('api key test teardown', () =>
    prisma.tenant.deleteMany({ where: { id: { in: [tenantA?.id, tenantB?.id].filter(Boolean) } } }),
  );
});

describe('issuing keys', () => {
  it('returns the plaintext key exactly once, and never stores it', async () => {
    const token = await login(ownerA.email);

    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Server key', type: 'TEST', scopes: ['chat', 'read'] });

    expect(res.status).toBe(201);
    expect(res.body.data.key).toMatch(/^sk_test_/);

    const stored = await runAsSystem('verify storage', () =>
      prisma.apiKey.findUnique({ where: { id: res.body.data.id } }),
    );
    expect(stored.keyHash).not.toBe(res.body.data.key);
    expect(stored.keyHash).toHaveLength(64); // sha256 hex

    // Listing must never hand the secret back.
    const list = await request(app).get('/v1/api-keys').set('Authorization', `Bearer ${token}`);
    expect(JSON.stringify(list.body)).not.toContain(res.body.data.key);
    expect(JSON.stringify(list.body)).not.toContain('keyHash');
  });

  it('lets a Developer issue keys', async () => {
    const token = await login(devA.email);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Dev key', type: 'TEST', scopes: ['chat'] });

    expect(res.status).toBe(201);
  });

  it('refuses an Editor — content roles do not mint credentials', async () => {
    const token = await login(`editor-a-${suffix}@test.dev`);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Sneaky key', type: 'LIVE', scopes: ['admin'] });

    expect(res.status).toBe(403);
  });

  it('rejects a widget key that is not locked to a domain', async () => {
    const token = await login(ownerA.email);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Open widget', type: 'PUBLIC_WIDGET', allowedDomains: [] });

    expect(res.status).toBe(422);
  });

  it('rejects an unknown scope', async () => {
    const token = await login(ownerA.email);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Bad scope', type: 'TEST', scopes: ['root'] });

    expect(res.status).toBe(422);
  });
});

describe('authenticating with a key', () => {
  let plaintextKey;

  beforeAll(async () => {
    const token = await login(ownerA.email);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Auth key', type: 'LIVE', scopes: ['chat'] });
    plaintextKey = res.body.data.key;
  });

  it('resolves the tenant from the key', async () => {
    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${plaintextKey}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: 'api_key', tenantId: tenantA.id, scopes: ['chat'] });
  });

  it('accepts the key on the X-API-Key header too', async () => {
    const res = await request(app).get('/v1/auth/me').set('X-API-Key', plaintextKey);
    expect(res.status).toBe(200);
  });

  it('rejects a made-up key', async () => {
    const res = await request(app)
      .get('/v1/auth/me')
      .set('Authorization', 'Bearer sk_live_totally-made-up-key-value-here');

    expect(res.status).toBe(401);
  });

  it('rejects a key whose first 16 characters match but whose secret does not', async () => {
    // Guards the prefix-lookup optimisation: the prefix narrows the search, but
    // the hash comparison is what actually authenticates.
    const forged = `${plaintextKey.slice(0, 16)}${'x'.repeat(plaintextKey.length - 16)}`;
    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${forged}`);

    expect(res.status).toBe(401);
  });

  it('stops working the moment the tenant is suspended', async () => {
    await runAsSystem('suspend for test', () =>
      prisma.tenant.update({ where: { id: tenantA.id }, data: { status: 'SUSPENDED' } }),
    );

    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${plaintextKey}`);
    expect(res.status).toBe(403);

    await runAsSystem('restore for test', () =>
      prisma.tenant.update({ where: { id: tenantA.id }, data: { status: 'ACTIVE' } }),
    );
  });

  it('stops working once revoked', async () => {
    const token = await login(ownerA.email);
    const created = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Doomed', type: 'TEST', scopes: ['chat'] });

    await request(app)
      .delete(`/v1/api-keys/${created.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${created.body.data.key}`);
    expect(res.status).toBe(401);
  });
});

describe('cross-tenant key access', () => {
  it('does not list another workspace’s keys', async () => {
    const token = await login(ownerA.email);
    const res = await request(app).get('/v1/api-keys').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    for (const key of res.body.data) {
      const stored = await runAsSystem('verify tenant', () =>
        prisma.apiKey.findUnique({ where: { id: key.id } }),
      );
      expect(stored.tenantId).toBe(tenantA.id);
    }
  });

  it('cannot revoke a key belonging to another workspace', async () => {
    const foreignKey = await runAsSystem('create a key for tenant B', () =>
      prisma.apiKey.create({
        data: {
          tenantId: tenantB.id,
          name: 'B key',
          type: 'TEST',
          keyPrefix: 'sk_test_bbbbbbb',
          keyHash: 'b'.repeat(64),
          scopes: ['chat'],
        },
      }),
    );

    const token = await login(ownerA.email);
    const res = await request(app)
      .delete(`/v1/api-keys/${foreignKey.id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);

    const survivor = await runAsSystem('verify', () =>
      prisma.apiKey.findUnique({ where: { id: foreignKey.id } }),
    );
    expect(survivor.revokedAt).toBeNull();
  });
});

describe('widget key domain lock', () => {
  let widgetKey;

  beforeAll(async () => {
    const token = await login(ownerA.email);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Site widget',
        type: 'PUBLIC_WIDGET',
        allowedDomains: ['example.com'],
      });
    widgetKey = res.body.data.key;
  });

  it('accepts a request from the registered domain', async () => {
    const res = await request(app)
      .get('/v1/auth/me')
      .set('X-API-Key', widgetKey)
      .set('Origin', 'https://example.com');

    expect(res.status).toBe(200);
  });

  it('accepts a subdomain of the registered domain', async () => {
    const res = await request(app)
      .get('/v1/auth/me')
      .set('X-API-Key', widgetKey)
      .set('Origin', 'https://www.example.com');

    expect(res.status).toBe(200);
  });

  it('rejects a lookalike domain', async () => {
    const res = await request(app)
      .get('/v1/auth/me')
      .set('X-API-Key', widgetKey)
      .set('Origin', 'https://notexample.com');

    expect(res.status).toBe(403);
  });

  it('rejects a request with no Origin at all', async () => {
    // A public key is only ever used from a browser, and a browser always sends
    // an Origin — so a missing one means the key has been lifted.
    const res = await request(app).get('/v1/auth/me').set('X-API-Key', widgetKey);
    expect(res.status).toBe(403);
  });

  it('forces a widget key down to chat scope regardless of what was requested', async () => {
    const token = await login(ownerA.email);
    const res = await request(app)
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Over-scoped widget',
        type: 'PUBLIC_WIDGET',
        scopes: ['chat', 'train', 'admin'],
        allowedDomains: ['example.org'],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.scopes).toEqual(['chat']);
  });
});
