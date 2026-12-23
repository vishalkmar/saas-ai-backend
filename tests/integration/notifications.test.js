import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { EVENTS, eventKeys, webhookEventTypes } from '../../src/config/events.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { clearSubscribers, describeStream, publish, subscribe } from '../../src/lib/notification-stream.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { runNotificationDigest } from '../../src/services/notification-digest.service.js';
import {
  emitEvent,
  getPreferenceMatrix,
  isChannelEnabled,
  listNotifications,
  markAllRead,
  markRead,
  setPreference,
} from '../../src/services/notification.service.js';
import {
  assertDeliverableUrl,
  createEndpoint,
  listEndpoints,
  runWebhookDeliveries,
  signPayload,
  verifySignature,
} from '../../src/services/webhook.service.js';

/**
 * Phase 11, module 11.10 — fan-out correctness.
 *
 * The properties worth the most attention are the ones that are silent when
 * wrong: an ADMIN-scoped event reaching a tenant webhook, a preference that
 * does not actually stop anything, and a signature that verifies when it
 * should not.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let superAdmin;
let tenant;
let owner;
const cleanup = { tenants: [], staff: [] };

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('notification test fixtures', async () => {
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `n-super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Su',
        lastName: 'Per',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });
    cleanup.staff.push(superAdmin.id);

    tenant = await prisma.tenant.create({
      data: {
        slug: `notif-${suffix}`,
        name: 'Notify Co',
        status: 'ACTIVE',
        contactEmail: `notify-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `owner-${suffix}@notify.test`,
        passwordHash,
        firstName: 'Ola',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('notification test teardown', async () => {
    await prisma.notificationEvent.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: cleanup.staff } } });
  });
  clearSubscribers();
});

beforeEach(async () => {
  sentMailbox.length = 0;
  clearSubscribers();
  vi.restoreAllMocks();
  await runAsSystem('reset preferences between tests', () =>
    prisma.notificationPreference.deleteMany({
      where: {
        OR: [
          { adminStaffId: superAdmin?.id },
          { tenantUserId: owner?.id },
          { tenantUserId: null, adminStaffId: null },
        ],
      },
    }),
  );
});

// =============================================================================
//  The catalog
// =============================================================================

describe('the event catalog', () => {
  it('every event has the shape the fan-out relies on', () => {
    for (const [key, definition] of Object.entries(EVENTS)) {
      expect(['ADMIN', 'TENANT', 'BOTH'], key).toContain(definition.scope);
      expect(['INFO', 'SUCCESS', 'WARNING', 'CRITICAL'], key).toContain(definition.level);
      expect(definition.channels.length, key).toBeGreaterThan(0);
      expect(typeof definition.title, key).toBe('function');
      expect(typeof definition.description, key).toBe('string');
    }
  });

  /**
   * The leak that matters most. An ADMIN event on a tenant webhook would post
   * one company's business to another company's endpoint.
   */
  it('no ADMIN-scoped event is subscribable by a tenant webhook', () => {
    for (const key of webhookEventTypes()) {
      expect(EVENTS[key].scope, key).not.toBe('ADMIN');
    }
  });

  it('every event is documented in docs/events.md', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const doc = await fs.readFile(path.resolve(import.meta.dirname, '../../docs/events.md'), 'utf8');

    const undocumented = eventKeys().filter((key) => !doc.includes(key));
    expect(
      undocumented,
      `These events exist in code but are not in docs/events.md: ${undocumented.join(', ')}`,
    ).toEqual([]);
  });

  it('every title renders without throwing on a sparse payload', () => {
    for (const [key, definition] of Object.entries(EVENTS)) {
      for (const side of ['ADMIN', 'TENANT']) {
        expect(() => definition.title({}, side), key).not.toThrow();
        expect(() => definition.body?.({}, side), key).not.toThrow();
      }
    }
  });
});

// =============================================================================
//  Fan-out
// =============================================================================

describe('fan-out', () => {
  it('records the event even when nothing is delivered', async () => {
    const result = await emitEvent('contract.sent', {
      contractId: 'x',
      contractNumber: 'CTR-1',
      signerEmail: 'a@b.test',
      companyName: 'Nobody',
    });

    expect(result.eventId).toBeTruthy();

    const row = await runAsSystem('verify', () =>
      prisma.notificationEvent.findUnique({ where: { id: result.eventId } }),
    );
    expect(row.type).toBe('contract.sent');
  });

  it('creates an in-app notification for every active admin', async () => {
    const result = await emitEvent('contract.signed', {
      contractId: 'c1',
      contractNumber: 'CTR-2',
      companyName: 'Acme',
      signerName: 'Jo',
    });

    expect(result.inApp).toBeGreaterThanOrEqual(1);

    const { data } = await listNotifications({ adminStaffId: superAdmin.id });
    expect(data.some((n) => n.title.includes('Acme'))).toBe(true);
  });

  it('gives each side its own wording on a BOTH event', async () => {
    await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );

    const admin = await listNotifications({ adminStaffId: superAdmin.id });
    const customer = await listNotifications({ tenantUserId: owner.id });

    expect(admin.data[0].title).toContain('Notify Co');
    expect(customer.data[0].title).toBe('Your workspace is live');
  });

  it('refuses a tenant-scoped event with no tenantId', async () => {
    const result = await emitEvent('usage.quota_warning', { percentUsed: 90 });
    expect(result.eventId).toBeNull();
  });

  it('does not throw on an unknown event type', async () => {
    const result = await emitEvent('nope.missing', {});
    expect(result.eventId).toBeNull();
  });

  /**
   * The business action already happened and is already committed. A broken
   * channel must not turn a successful activation into a failed request.
   */
  it('survives a channel that throws', async () => {
    const webhooks = await import('../../src/services/webhook.service.js');
    vi.spyOn(webhooks, 'queueWebhookDeliveries').mockRejectedValueOnce(new Error('boom'));

    const result = await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );

    // The in-app notifications still happened.
    expect(result.eventId).toBeTruthy();
    expect(result.inApp).toBeGreaterThanOrEqual(1);
  });
});

// =============================================================================
//  Preferences
// =============================================================================

describe('preferences', () => {
  it('defaults to on when nothing is configured', async () => {
    expect(await isChannelEnabled({ adminStaffId: superAdmin.id }, 'contract.signed', 'IN_APP')).toBe(true);
  });

  it('a personal opt-out stops delivery', async () => {
    await setPreference({
      adminStaffId: superAdmin.id,
      eventType: 'contract.signed',
      channel: 'IN_APP',
      enabled: false,
    });

    expect(await isChannelEnabled({ adminStaffId: superAdmin.id }, 'contract.signed', 'IN_APP')).toBe(false);
  });

  it('a personal setting beats the system default', async () => {
    await setPreference({ eventType: 'contract.signed', channel: 'IN_APP', enabled: false });
    await setPreference({
      adminStaffId: superAdmin.id,
      eventType: 'contract.signed',
      channel: 'IN_APP',
      enabled: true,
    });

    expect(await isChannelEnabled({ adminStaffId: superAdmin.id }, 'contract.signed', 'IN_APP')).toBe(true);
  });

  it('`*` applies to every event', async () => {
    await setPreference({ adminStaffId: superAdmin.id, eventType: '*', channel: 'IN_APP', enabled: false });

    expect(await isChannelEnabled({ adminStaffId: superAdmin.id }, 'contract.signed', 'IN_APP')).toBe(false);
    expect(await isChannelEnabled({ adminStaffId: superAdmin.id }, 'lead.submitted', 'IN_APP')).toBe(false);
  });

  /**
   * The catalog is the floor. Enabling a channel an event does not support
   * would let an admin post ADMIN-scoped business to a customer endpoint.
   */
  it('cannot enable a channel the catalog does not list', async () => {
    await setPreference({
      adminStaffId: superAdmin.id,
      eventType: 'lead.submitted',
      channel: 'WEBHOOK',
      enabled: true,
    });

    expect(await isChannelEnabled({ adminStaffId: superAdmin.id }, 'lead.submitted', 'WEBHOOK')).toBe(false);
  });

  it('refuses an unknown event or channel', async () => {
    await expect(setPreference({ eventType: 'nope', channel: 'IN_APP', enabled: true })).rejects.toThrow(
      /unknown event/i,
    );
    await expect(setPreference({ eventType: '*', channel: 'CARRIER_PIGEON', enabled: true })).rejects.toThrow(
      /unknown channel/i,
    );
  });

  it('the matrix reports every event with what is resolved', async () => {
    const matrix = await getPreferenceMatrix({ adminStaffId: superAdmin.id });

    expect(matrix).toHaveLength(eventKeys().length);
    const signed = matrix.find((m) => m.type === 'contract.signed');
    expect(signed.channels.find((c) => c.channel === 'WEBHOOK').available).toBe(false);
    expect(signed.channels.find((c) => c.channel === 'IN_APP').available).toBe(true);
  });
});

// =============================================================================
//  Read state
// =============================================================================

describe('read state', () => {
  it('marks one read and counts the rest', async () => {
    await emitEvent('contract.signed', {
      contractId: 'c',
      contractNumber: 'CTR-3',
      companyName: 'ReadCo',
      signerName: 'Jo',
    });

    const before = await listNotifications({ adminStaffId: superAdmin.id });
    expect(before.unread).toBeGreaterThan(0);

    await markRead({ adminStaffId: superAdmin.id }, [before.data[0].id]);

    const after = await listNotifications({ adminStaffId: superAdmin.id });
    expect(after.unread).toBe(before.unread - 1);
  });

  /**
   * Scoped in the `where`, not checked afterwards: another person's id simply
   * matches nothing, so there is no way to mark their notification read.
   */
  it('cannot mark somebody else’s notification read', async () => {
    await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );

    const theirs = await listNotifications({ tenantUserId: owner.id });
    const result = await markRead({ adminStaffId: superAdmin.id }, [theirs.data[0].id]);

    expect(result.marked).toBe(0);
    const still = await listNotifications({ tenantUserId: owner.id });
    expect(still.data[0].readAt).toBeNull();
  });

  it('marks everything read at once', async () => {
    await markAllRead({ adminStaffId: superAdmin.id });
    const after = await listNotifications({ adminStaffId: superAdmin.id });
    expect(after.unread).toBe(0);
  });
});

// =============================================================================
//  Webhooks
// =============================================================================

describe('webhook endpoints', () => {
  it('refuses a private or loopback address', () => {
    for (const url of [
      'http://localhost:6379',
      'http://127.0.0.1/x',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/hook',
      'http://192.168.1.5/hook',
      'http://172.16.0.1/hook',
      'https://db.internal/hook',
    ]) {
      expect(() => assertDeliverableUrl(url), url).toThrow(/private network/i);
    }
  });

  it('refuses a non-http scheme and accepts a real one', () => {
    expect(() => assertDeliverableUrl('ftp://a.example/x')).toThrow(/http or https/i);
    expect(() => assertDeliverableUrl('not a url')).toThrow(/valid URL/i);
    expect(() => assertDeliverableUrl('https://hooks.example.com/x')).not.toThrow();
  });

  it('returns the secret once and never again', async () => {
    const endpoint = await createEndpoint(tenant.id, {
      url: `https://hooks.example.com/${suffix}`,
      events: ['tenant.activated'],
    });

    expect(endpoint.secret).toMatch(/^whsec_/);

    const listed = await listEndpoints(tenant.id);
    expect(listed[0].secret).toBeUndefined();
    expect(listed[0].secretHint).toMatch(/…$/);
  });

  it('refuses an event a tenant may not subscribe to', async () => {
    await expect(
      createEndpoint(tenant.id, {
        url: `https://hooks.example.com/admin-${suffix}`,
        events: ['lead.submitted'],
      }),
    ).rejects.toThrow(/subscribe/i);
  });

  it('queues a delivery only for a subscribed endpoint', async () => {
    const endpoint = await createEndpoint(tenant.id, {
      url: `https://hooks.example.com/sub-${suffix}`,
      events: ['tenant.activated'],
    });

    await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );
    // Not subscribed to this one.
    await emitEvent(
      'billing.payment_succeeded',
      { tenantId: tenant.id, invoiceNumber: 'INV-1', amountMinor: 100, currency: 'INR' },
      { tenantId: tenant.id },
    );

    const deliveries = await runAsSystem('verify', () =>
      prisma.webhookDelivery.findMany({ where: { endpointId: endpoint.id } }),
    );

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].eventType).toBe('tenant.activated');
  });

  it('never queues an ADMIN-scoped event, whatever is subscribed', async () => {
    const before = await runAsSystem('count', () => prisma.webhookDelivery.count());
    await emitEvent('lead.submitted', {
      leadId: 'x',
      companyName: 'Leak Co',
      contactName: 'A',
      email: 'a@b.test',
    });
    const after = await runAsSystem('count', () => prisma.webhookDelivery.count());

    expect(after).toBe(before);
  });
});

describe('webhook signing', () => {
  const secret = 'whsec_test_secret';
  const body = JSON.stringify({ id: 'e1', type: 'tenant.activated' });

  it('verifies a signature it produced', () => {
    const t = Math.floor(Date.now() / 1000);
    const header = `t=${t},v1=${signPayload(secret, body, t)}`;
    expect(verifySignature({ secret, rawBody: body, header })).toBe(true);
  });

  it('rejects a tampered body', () => {
    const t = Math.floor(Date.now() / 1000);
    const header = `t=${t},v1=${signPayload(secret, body, t)}`;
    expect(verifySignature({ secret, rawBody: `${body} `, header })).toBe(false);
  });

  it('rejects the wrong secret', () => {
    const t = Math.floor(Date.now() / 1000);
    const header = `t=${t},v1=${signPayload('whsec_other', body, t)}`;
    expect(verifySignature({ secret, rawBody: body, header })).toBe(false);
  });

  /**
   * The reason the timestamp is inside the signed material. Without it a
   * captured delivery replays forever.
   */
  it('rejects a replay outside the tolerance', () => {
    const old = Math.floor(Date.now() / 1000) - 3600;
    const header = `t=${old},v1=${signPayload(secret, body, old)}`;
    expect(verifySignature({ secret, rawBody: body, header })).toBe(false);
  });

  it('rejects a malformed header', () => {
    expect(verifySignature({ secret, rawBody: body, header: 'nonsense' })).toBe(false);
    expect(verifySignature({ secret, rawBody: body, header: '' })).toBe(false);
  });
});

describe('webhook delivery', () => {
  it('marks a 2xx delivered and resets the failure count', async () => {
    const endpoint = await createEndpoint(tenant.id, {
      url: `https://hooks.example.com/ok-${suffix}`,
      events: ['tenant.activated'],
    });

    await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      status: 200,
      text: async () => 'ok',
    });

    await runWebhookDeliveries({});

    const delivery = await runAsSystem('verify', () =>
      prisma.webhookDelivery.findFirst({ where: { endpointId: endpoint.id } }),
    );
    expect(delivery.status).toBe('DELIVERED');
    expect(delivery.deliveredAt).not.toBeNull();

    // Phase 48.1: metered once per delivered event, and only once on a re-run.
    await runWebhookDeliveries({});
    const metered = await runAsSystem('read webhook usage', () =>
      prisma.usageRecord.findMany({ where: { metric: 'WEBHOOK_DELIVERIES', resourceId: endpoint.id } }),
    );
    expect(metered.map((row) => [row.tenantId, row.feature, row.quantity, row.idempotencyKey])).toEqual([
      [tenant.id, 'INTEGRATION', 1, `webhook:${delivery.id}`],
    ]);
  });

  it('schedules a retry on a 500', async () => {
    const endpoint = await createEndpoint(tenant.id, {
      url: `https://hooks.example.com/fail-${suffix}`,
      events: ['tenant.activated'],
    });

    await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      status: 500,
      text: async () => 'server error',
    });

    await runWebhookDeliveries({});

    const delivery = await runAsSystem('verify', () =>
      prisma.webhookDelivery.findFirst({
        where: { endpointId: endpoint.id },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(delivery.status).toBe('RETRYING');
    expect(delivery.nextRetryAt).toBeInstanceOf(Date);
  });

  it('sends the signature header the docs describe', async () => {
    await createEndpoint(tenant.id, {
      url: `https://hooks.example.com/sig-${suffix}`,
      events: ['tenant.activated'],
    });

    await emitEvent(
      'tenant.activated',
      { tenantId: tenant.id, tenantName: 'Notify Co', planName: 'Growth' },
      { tenantId: tenant.id },
    );

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ status: 200, text: async () => 'ok' });

    await runWebhookDeliveries({});

    const [, init] = fetchMock.mock.calls.at(-1);
    expect(init.headers['x-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(init.redirect).toBe('manual');
  });

  it('reports what it would do without delivering', async () => {
    const result = await runWebhookDeliveries({ dryRun: true });
    expect(result.dryRun).toBe(true);
  });
});

// =============================================================================
//  Digest
// =============================================================================

describe('the digest', () => {
  /*
   * Start from an empty queue.
   *
   * These tests assert on what the *next* digest contains, which is only
   * meaningful if nothing is already waiting. A suite that was interrupted —
   * or another file that emitted a digestible event — leaves undigested
   * notifications behind, and the next run then finds somebody else's item in
   * its digest and fails for a reason that has nothing to do with the code.
   */
  beforeAll(async () => {
    await runNotificationDigest({});
    sentMailbox.length = 0;
  });

  it('batches a digestible event instead of emailing it now', async () => {
    sentMailbox.length = 0;

    await emitEvent('contract.sent', {
      contractId: 'd1',
      contractNumber: 'CTR-D',
      signerEmail: 'a@b.test',
      companyName: 'Digest Co',
    });

    // Nothing sent yet — the in-app notification appeared, the email waits.
    expect(sentMailbox.filter((m) => m.tag?.startsWith('contract'))).toHaveLength(0);

    const result = await runNotificationDigest({});
    expect(result.sent).toBeGreaterThanOrEqual(1);
    expect(sentMailbox.some((m) => m.tag === 'notification.digest')).toBe(true);
  });

  it('does not include something already read', async () => {
    await emitEvent('contract.sent', {
      contractId: 'd2',
      contractNumber: 'CTR-E',
      signerEmail: 'a@b.test',
      companyName: 'Read Co',
    });

    await markAllRead({ adminStaffId: superAdmin.id });

    sentMailbox.length = 0;
    await runNotificationDigest({});

    const digest = sentMailbox.find((m) => m.tag === 'notification.digest' && m.to === superAdmin.email);
    expect(digest?.html ?? '').not.toContain('Read Co');
  });

  it('does not repeat an item in the next digest', async () => {
    await emitEvent('contract.sent', {
      contractId: 'd3',
      contractNumber: 'CTR-F',
      signerEmail: 'a@b.test',
      companyName: 'Once Co',
    });

    await runNotificationDigest({});
    sentMailbox.length = 0;
    await runNotificationDigest({});

    const digest = sentMailbox.find((m) => m.tag === 'notification.digest' && m.to === superAdmin.email);
    expect(digest?.html ?? '').not.toContain('Once Co');
  });

  it('reports what it would send without sending', async () => {
    const result = await runNotificationDigest({ dryRun: true });
    expect(result.dryRun).toBe(true);
  });
});

// =============================================================================
//  The stream
// =============================================================================

describe('the live stream', () => {
  it('publishes to a subscriber and reports the connection', () => {
    const frames = [];
    const unsubscribe = subscribe('admin:test', (f) => frames.push(f));

    expect(describeStream().connections).toBe(1);
    publish('admin:test', { title: 'hello' });

    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain('event: notification');
    expect(frames[0]).toContain('hello');

    unsubscribe();
    expect(describeStream().connections).toBe(0);
  });

  it('drops a subscriber whose socket has died', () => {
    subscribe('admin:dead', () => {
      throw new Error('EPIPE');
    });

    // Must not throw out to the caller — a dead connection is normal.
    expect(() => publish('admin:dead', { title: 'x' })).not.toThrow();
    expect(describeStream().connections).toBe(0);
  });

  it('publishing to nobody is a no-op', () => {
    expect(publish('admin:nobody', { title: 'x' })).toBe(0);
  });
});

// =============================================================================
//  Routes
// =============================================================================

describe('routes', () => {
  it('serves an admin their own notifications', async () => {
    const token = await login(superAdmin.email);
    const { body } = await request(app)
      .get('/v1/notifications')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body).toHaveProperty('unread');
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('serves the preference matrix', async () => {
    const token = await login(superAdmin.email);
    const { body } = await request(app)
      .get('/v1/notifications/preferences')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body.data).toHaveLength(eventKeys().length);
  });

  it('serves the admin notification health', async () => {
    const token = await login(superAdmin.email);
    const { body } = await request(app)
      .get('/v1/admin/notifications/health')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body.data).toHaveProperty('webhooks');
    expect(body.data.stream.crossInstance).toBe(false);
  });

  it('requires a signed-in human', async () => {
    await request(app).get('/v1/notifications').expect(401);
  });
});
