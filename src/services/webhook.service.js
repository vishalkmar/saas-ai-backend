import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { webhookEventTypes } from '../config/events.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { decryptSecret, encryptionCapability, encryptSecret, isEncrypted } from '../lib/field-crypto.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { recordUsage } from './usage.service.js';
import { BlockedUrlError, assertAllowedUrl, publicDispatcher } from '../lib/url-guard.js';

const log = createLogger('webhook');

const DELIVERY_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_CHARS = 2000;

/**
 * Outbound webhooks (module 11.08).
 *
 * A tenant registers a URL; we POST a signed JSON body when a subscribed event
 * happens. This is the same contract Cashfree offers us in Phase 7, and it is
 * built the same way — because the properties that made *their* webhooks
 * survivable are the ones our customers need from ours.
 *
 * ## Signing
 *
 * `HMAC-SHA256(secret, timestamp + '.' + rawBody)`, sent as
 * `X-Signature: t=<timestamp>,v1=<hex>`.
 *
 * The timestamp is **inside** the signed material, not beside it. Signing the
 * body alone lets an attacker who captures one delivery replay it forever;
 * including the timestamp means a receiver can reject anything old, and the
 * attacker cannot move the clock without breaking the signature.
 *
 * ## Retries
 *
 * Exponential, capped, and a delivery that keeps failing eventually goes DEAD
 * rather than retrying forever. An endpoint that has been down for two days is
 * not coming back inside this delivery's lifetime, and a queue that never
 * drains is a queue that hides the ones that would have succeeded.
 */

/** Minutes between attempts. Six tries over roughly 12 hours. */
const RETRY_SCHEDULE_MIN = [1, 5, 30, 120, 360, 720];

// =============================================================================
//  Endpoints
// =============================================================================

/**
 * @param {string} tenantId
 * @param {{url: string, events: string[], description?: string}} payload
 */
export async function createEndpoint(tenantId, payload) {
  assertDeliverableUrl(payload.url);
  assertKnownEvents(payload.events);

  const existing = await runAsSystem('check for a duplicate endpoint', () =>
    prisma.webhookEndpoint.findFirst({ where: { tenantId, url: payload.url } }),
  );
  if (existing) {
    throw new ConflictError('That URL is already registered for this workspace.');
  }

  // 32 bytes. The receiver needs it to verify, so it is returned in full
  // exactly once — on create — and never again.
  const secret = newSecret();

  const created = await runAsSystem('create a webhook endpoint', () =>
    prisma.webhookEndpoint.create({
      data: { tenantId, url: payload.url, secret: sealSecret(secret), events: payload.events },
    }),
  );
  const endpoint = { ...created, secret };

  await recordAudit({
    action: 'webhook.endpoint_created',
    entityType: 'WebhookEndpoint',
    entityId: endpoint.id,
    tenantId,
    after: { url: endpoint.url, events: endpoint.events },
  });

  log.info({ tenantId, url: endpoint.url }, 'Webhook endpoint created');
  return endpoint;
}

export async function listEndpoints(tenantId) {
  const endpoints = await runAsSystem('list webhook endpoints', () =>
    prisma.webhookEndpoint.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    }),
  );

  // The secret is shown once, at creation. Anything that lists endpoints must
  // not hand it back — it is the credential the receiver verifies with.
  return endpoints.map(({ secret, ...rest }) => ({ ...rest, secretHint: hintOf(secret) }));
}

export async function updateEndpoint(tenantId, id, patch) {
  const endpoint = await requireEndpoint(tenantId, id);

  if (patch.url) assertDeliverableUrl(patch.url);
  if (patch.events) assertKnownEvents(patch.events);

  const updated = await runAsSystem('update a webhook endpoint', () =>
    prisma.webhookEndpoint.update({
      where: { id },
      data: {
        ...(patch.url ? { url: patch.url } : {}),
        ...(patch.events ? { events: patch.events } : {}),
        ...(patch.isActive === undefined ? {} : { isActive: patch.isActive }),
        // Any edit clears the failure counter: the customer has presumably just
        // fixed whatever was wrong, and holding the old count against them
        // would disable a working endpoint.
        failureCount: 0,
      },
    }),
  );

  await recordAudit({
    action: 'webhook.endpoint_updated',
    entityType: 'WebhookEndpoint',
    entityId: id,
    tenantId,
    before: { url: endpoint.url, events: endpoint.events, isActive: endpoint.isActive },
    after: { url: updated.url, events: updated.events, isActive: updated.isActive },
  });

  const { secret, ...rest } = updated;
  return { ...rest, secretHint: hintOf(secret) };
}

export async function deleteEndpoint(tenantId, id) {
  await requireEndpoint(tenantId, id);

  await runAsSystem('delete a webhook endpoint', () => prisma.webhookEndpoint.delete({ where: { id } }));

  await recordAudit({
    action: 'webhook.endpoint_deleted',
    entityType: 'WebhookEndpoint',
    entityId: id,
    tenantId,
  });
}

/** Rotate the signing secret. The new one is returned once. */
export async function rotateSecret(tenantId, id) {
  await requireEndpoint(tenantId, id);

  const secret = newSecret();
  const rotated = await runAsSystem('rotate a webhook secret', () =>
    prisma.webhookEndpoint.update({ where: { id }, data: { secret: sealSecret(secret) } }),
  );
  const updated = { ...rotated, secret };

  await recordAudit({
    action: 'webhook.secret_rotated',
    entityType: 'WebhookEndpoint',
    entityId: id,
    tenantId,
  });

  log.warn({ tenantId, endpointId: id }, 'Webhook secret rotated');
  return updated;
}

// =============================================================================
//  The signing secret at rest (module 30.07)
// =============================================================================

/*
 * Encrypted with the same key and scheme as integration credentials. Unlike a
 * password it cannot be hashed — every delivery is signed with it — so the
 * next best thing is that a copy of the database alone does not let anyone
 * forge deliveries to a customer's endpoint.
 *
 * Rows written before Phase 30 hold the secret in the clear; `openSecret`
 * reads both, and `scripts/encrypt-webhook-secrets.mjs` converts them.
 * Production refuses to start without the key (src/config/env.js); in
 * development without one, secrets are stored as before, and the log says so.
 */

function newSecret() {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

export function sealSecret(secret) {
  if (encryptionCapability().available) return encryptSecret(secret);
  log.warn('FIELD_ENCRYPTION_KEY is not set — storing a webhook secret unencrypted');
  return secret;
}

export function openSecret(stored) {
  return isEncrypted(stored) ? decryptSecret(stored) : stored;
}

function hintOf(stored) {
  return `${openSecret(stored).slice(0, 12)}…`;
}

async function requireEndpoint(tenantId, id) {
  const endpoint = await runAsSystem('load a webhook endpoint', () =>
    prisma.webhookEndpoint.findFirst({ where: { id, tenantId } }),
  );
  // Scoped by tenant in the query, so another workspace's endpoint is simply
  // not found rather than found-then-refused.
  if (!endpoint) throw new NotFoundError('Webhook endpoint');
  return endpoint;
}

/**
 * Refuse a URL we should not be posting to.
 *
 * **This is an SSRF guard, not a formatting check.** A tenant controls this
 * value, and the server will fetch it. Without the loopback and private-range
 * blocks, `http://169.254.169.254/latest/meta-data/` turns the webhook feature
 * into a way to read cloud instance credentials, and `http://localhost:6379`
 * turns it into a way to talk to our own Redis.
 *
 * DNS rebinding is not covered here — a hostname that resolves to a private
 * address at delivery time still gets through. Closing that needs resolution at
 * connect time, which is worth doing when this is exposed publicly.
 */
export function assertDeliverableUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError({ url: value }, 'That is not a valid URL.');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ValidationError({ url: value }, 'A webhook URL must be http or https.');
  }

  /*
   * Security phase: the shared SSRF guard, not a regex. The regex this
   * replaced let `http://[::1]/`, `http://[::ffff:127.0.0.1]/`, `http://0.0.0.0/`,
   * `http://100.64.0.1/` and `*.localhost` through. Names are checked again at
   * delivery, on the address actually dialled (`publicDispatcher`), which is
   * what stops a name that later resolves to a private address.
   */
  try {
    assertAllowedUrl(url);
  } catch (error) {
    if (error instanceof BlockedUrlError) {
      throw new ValidationError(
        { url: value },
        'That address is on a private network and cannot be reached from here.',
      );
    }
    throw error;
  }
}

function assertKnownEvents(events) {
  const allowed = new Set(webhookEventTypes());
  const unknown = (events ?? []).filter((e) => !allowed.has(e));

  if (unknown.length > 0) {
    throw new ValidationError(
      { unknown, allowed: [...allowed] },
      `Not events you can subscribe to: ${unknown.join(', ')}`,
    );
  }
}

// =============================================================================
//  Delivery
// =============================================================================

/**
 * Queue a delivery for every endpoint subscribed to this event.
 *
 * Rows are created and left for the sweep rather than posted inline. A tenant's
 * slow endpoint must not add ten seconds to the request that paid an invoice.
 */
export async function queueWebhookDeliveries({ tenantId, eventId, eventType, payload }) {
  const endpoints = await runAsSystem('find subscribed endpoints', () =>
    prisma.webhookEndpoint.findMany({
      where: { tenantId, isActive: true, events: { has: eventType } },
    }),
  );

  if (endpoints.length === 0) return 0;

  await runAsSystem('queue webhook deliveries', () =>
    prisma.webhookDelivery.createMany({
      data: endpoints.map((endpoint) => ({
        endpointId: endpoint.id,
        eventId,
        eventType,
        payload: envelope(eventType, eventId, payload),
        status: 'QUEUED',
        nextRetryAt: new Date(),
      })),
    }),
  );

  return endpoints.length;
}

/**
 * The body a receiver actually gets.
 *
 * `id` and `createdAt` are the receiver's idempotency handle: the same delivery
 * may arrive twice, and without a stable id they have no way to tell a retry
 * from a second event.
 */
function envelope(type, eventId, data) {
  return {
    id: eventId,
    type,
    createdAt: new Date().toISOString(),
    data,
  };
}

/**
 * `HMAC-SHA256(secret, "<timestamp>.<body>")`.
 *
 * Exported because the developer documentation shows receivers how to verify,
 * and the code in the docs should be the code that runs.
 */
export function signPayload(secret, rawBody, timestamp) {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifySignature({ secret, rawBody, header, toleranceSeconds = 300 }) {
  const parts = Object.fromEntries(
    String(header ?? '')
      .split(',')
      .map((p) => p.split('=').map((s) => s.trim())),
  );

  if (!parts.t || !parts.v1) return false;

  const age = Math.abs(Date.now() / 1000 - Number(parts.t));
  if (!Number.isFinite(age) || age > toleranceSeconds) return false;

  const expected = Buffer.from(signPayload(secret, rawBody, parts.t));
  const given = Buffer.from(parts.v1);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Deliver everything that is due.
 *
 * Runs on the scheduler. Each delivery is independent — one endpoint timing out
 * must not delay the rest — but they run sequentially rather than in parallel,
 * because a burst of concurrent outbound requests to arbitrary customer URLs is
 * exactly the shape of an accidental denial-of-service.
 */
export async function runWebhookDeliveries({ now = new Date(), limit = 100, dryRun = false } = {}) {
  const due = await runAsSystem('find webhook deliveries that are due', () =>
    prisma.webhookDelivery.findMany({
      where: {
        status: { in: ['QUEUED', 'RETRYING'] },
        nextRetryAt: { not: null, lte: now },
      },
      orderBy: { nextRetryAt: 'asc' },
      take: limit,
      include: { endpoint: true },
    }),
  );

  if (dryRun) {
    return { dryRun: true, wouldDeliver: due.length, events: due.map((d) => d.eventType) };
  }

  let delivered = 0;
  let failed = 0;

  for (const delivery of due) {
    const result = await attemptDelivery(delivery);
    if (result.ok) delivered += 1;
    else failed += 1;
  }

  if (due.length > 0) {
    log.info({ due: due.length, delivered, failed }, 'Webhook delivery sweep finished');
  }
  return { attempted: due.length, delivered, failed };
}

async function attemptDelivery(delivery) {
  const attempt = delivery.attempt + 1;
  const rawBody = JSON.stringify(delivery.payload);
  const timestamp = Math.floor(Date.now() / 1000);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

  try {
    const response = await fetch(delivery.endpoint.url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'AI-Agent-Platform-Webhooks/1',
        'x-event-type': delivery.eventType,
        'x-delivery-id': delivery.id,
        'x-signature': `t=${timestamp},v1=${signPayload(openSecret(delivery.endpoint.secret), rawBody, timestamp)}`,
      },
      body: rawBody,
      // No redirects. A 302 to an internal address would walk straight around
      // the SSRF check that was applied to the registered URL.
      redirect: 'manual',
      // Re-checks the address at connect time (DNS rebinding, security phase).
      dispatcher: publicDispatcher(),
    });

    // Anything but 2xx is a failure, including a redirect. A receiver that
    // wants us elsewhere should be registered elsewhere.
    const ok = response.status >= 200 && response.status < 300;
    const body = await response.text().catch(() => '');

    if (ok) {
      await recordSuccess(delivery, attempt, response.status, body);
      return { ok: true };
    }

    await recordFailure(delivery, attempt, response.status, body);
    return { ok: false };
  } catch (error) {
    const reason = error.name === 'AbortError' ? 'Timed out' : (error.message ?? 'Request failed');
    await recordFailure(delivery, attempt, null, reason);
    return { ok: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function recordSuccess(delivery, attempt, status, body) {
  const [, endpoint] = await runAsSystem('record a webhook delivery', () =>
    prisma.$transaction([
      prisma.webhookDelivery.update({
        where: { id: delivery.id },
        data: {
          status: 'DELIVERED',
          attempt,
          responseStatus: status,
          responseBody: body.slice(0, MAX_RESPONSE_CHARS),
          deliveredAt: new Date(),
          nextRetryAt: null,
        },
      }),
      prisma.webhookEndpoint.update({
        where: { id: delivery.endpointId },
        // A success resets the counter — an endpoint that works now is working,
        // whatever it did last week.
        data: { failureCount: 0, lastDeliveryAt: new Date() },
      }),
    ]),
  );

  // Once per delivered event, whatever attempt got it through (Phase 48.1).
  await recordUsage({
    tenantId: endpoint.tenantId,
    metric: 'WEBHOOK_DELIVERIES',
    quantity: 1,
    feature: 'INTEGRATION',
    channel: 'webhook',
    actorType: 'SYSTEM',
    resourceType: 'webhook_endpoint',
    resourceId: delivery.endpointId,
    idempotencyKey: `webhook:${delivery.id}`,
  });
}

async function recordFailure(delivery, attempt, status, body) {
  const delayMinutes = RETRY_SCHEDULE_MIN[attempt - 1];
  const willRetry = delayMinutes !== undefined;

  await runAsSystem('record a failed webhook delivery', () =>
    prisma.$transaction([
      prisma.webhookDelivery.update({
        where: { id: delivery.id },
        data: {
          // DEAD, not FAILED, once the schedule is exhausted: it distinguishes
          // "will be tried again" from "nobody is going to try this again",
          // which is the difference between a queue and a graveyard.
          status: willRetry ? 'RETRYING' : 'DEAD',
          attempt,
          responseStatus: status,
          responseBody: String(body ?? '').slice(0, MAX_RESPONSE_CHARS),
          nextRetryAt: willRetry ? new Date(Date.now() + delayMinutes * 60_000) : null,
        },
      }),
      prisma.webhookEndpoint.update({
        where: { id: delivery.endpointId },
        data: { failureCount: { increment: 1 }, lastDeliveryAt: new Date() },
      }),
    ]),
  );

  if (!willRetry) {
    log.warn(
      { endpointId: delivery.endpointId, eventType: delivery.eventType },
      'Webhook delivery is dead after every retry',
    );
  }
}

/**
 * Disable endpoints that have failed continuously.
 *
 * Not a punishment — a broken endpoint that stays subscribed means every event
 * queues a delivery that will fail, and the queue fills with work nobody wants
 * done. The customer re-enables it from the integrations screen once it is
 * fixed, and any edit resets the counter.
 */
export async function disableFailingEndpoints({ threshold = 50, dryRun = false } = {}) {
  const failing = await runAsSystem('find endpoints that keep failing', () =>
    prisma.webhookEndpoint.findMany({
      where: { isActive: true, failureCount: { gte: threshold } },
    }),
  );

  if (dryRun) return { dryRun: true, wouldDisable: failing.length };

  for (const endpoint of failing) {
    await runAsSystem('disable a failing endpoint', () =>
      prisma.webhookEndpoint.update({ where: { id: endpoint.id }, data: { isActive: false } }),
    );

    await recordAudit({
      action: 'webhook.endpoint_disabled',
      entityType: 'WebhookEndpoint',
      entityId: endpoint.id,
      tenantId: endpoint.tenantId,
      after: { failureCount: endpoint.failureCount },
      reason: `Disabled after ${endpoint.failureCount} consecutive failures`,
      actor: { type: 'SYSTEM' },
    });
  }

  if (failing.length > 0) log.warn({ count: failing.length }, 'Disabled failing webhook endpoints');
  return { disabled: failing.length };
}

/** Recent deliveries for one endpoint, for the customer's own debugging. */
export async function listDeliveries(tenantId, endpointId, { limit = 50 } = {}) {
  await requireEndpoint(tenantId, endpointId);

  return runAsSystem('list webhook deliveries', () =>
    prisma.webhookDelivery.findMany({
      where: { endpointId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    }),
  );
}

/**
 * Send a test event, so a customer can verify their endpoint before relying on
 * it. Queued like any other delivery — a "test" that took a different code path
 * would prove nothing about the real one.
 */
export async function sendTestEvent(tenantId, endpointId) {
  const endpoint = await requireEndpoint(tenantId, endpointId);

  const delivery = await runAsSystem('queue a test webhook', () =>
    prisma.webhookDelivery.create({
      data: {
        endpointId: endpoint.id,
        eventType: 'webhook.test',
        payload: envelope('webhook.test', null, {
          message: 'If you are reading this, your endpoint and signature verification both work.',
          tenantId,
        }),
        status: 'QUEUED',
        nextRetryAt: new Date(),
      },
    }),
  );

  const result = await attemptDelivery({ ...delivery, endpoint });

  return runAsSystem('read back the test delivery', () =>
    prisma.webhookDelivery.findUnique({ where: { id: delivery.id } }),
  ).then((row) => ({ ...row, ok: result.ok }));
}

export { RETRY_SCHEDULE_MIN };
