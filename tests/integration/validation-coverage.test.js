import { describe, expect, it } from 'vitest';

import { routeTable } from '../helpers/route-table.js';

/**
 * Phase 30, module 30.04 — every endpoint validates its input. No exceptions
 * except the ones written down here, with the reason.
 *
 * The route list is read off the live router, so a route added tomorrow
 * without a schema fails this test tomorrow. "Validates" means a `validate()`
 * middleware covering that part of the request sits in front of the handler —
 * on the route itself or inherited from its router.
 */

const { createApp } = await import('../../src/app.js');

/**
 * Routes whose body is not JSON for a schema to check, and what checks it
 * instead.
 */
const BODY_EXEMPT = {
  // Signed by the sender over the raw bytes; the signature is the validation,
  // and the payload shape is the provider's.
  'POST /v1/billing/webhook/cashfree': 'Cashfree signature over the raw body',
  'POST /v1/webhooks/whatsapp/': 'Meta signature, per tenant',
  'POST /v1/webhooks/telegram/:botId': 'Telegram secret-token header, per bot',
  'POST /v1/voice/telephony/incoming': 'Telephony provider signature',
  'POST /v1/voice/telephony/status': 'Telephony provider signature',
  'POST /v1/voice/agent/calls/:callId/answer': 'Telephony provider signature, per workspace account',
  'POST /v1/voice/agent/calls/:callId/turn': 'Telephony provider signature, per workspace account',
  'POST /v1/voice/agent/calls/:callId/status': 'Telephony provider signature, per workspace account',
  'POST /v1/voice/agent/incoming': 'Telephony provider signature, per workspace account',
  'POST /v1/voice/agent/incoming/status': 'Telephony provider signature, per workspace account',
  // Binary uploads: type sniffed, size capped and virus-scanned downstream.
  'POST /v1/tenant/uploads/:id/content': 'Raw file bytes (express.raw, size-capped, scanned)',
  'POST /v1/tenant/voice/calls/:id/utterance': 'Raw audio bytes (express.raw, size-capped)',
  'POST /v1/admin/contracts/:id/upload-signed': 'Raw PDF bytes, checked by contract.service',
  'POST /v1/training/agents/:agentId/answers/import': 'Raw CSV/XLSX bytes (express.raw 5mb), parsed by trained-answer.service',
  'POST /v1/bots/media': 'Raw file bytes (express.raw 16mb; type and size checked by storeBotMedia)',
};

describe('input validation coverage', () => {
  const routes = routeTable(createApp());

  it('finds the routes it is checking', () => {
    // A guard against the walker silently finding nothing.
    expect(routes.length).toBeGreaterThan(150);
  });

  it('validates the body of every route that takes one', () => {
    const missing = routes
      .filter((r) => ['POST', 'PUT', 'PATCH'].includes(r.method))
      .filter((r) => !BODY_EXEMPT[`${r.method} ${r.path}`])
      .filter((r) => !r.handlers.some((h) => h.validates?.includes('body')))
      .map((r) => `${r.method} ${r.path}`);

    expect(missing, 'add validate({ body }) — or `noBody` for an action that takes none').toEqual([]);
  });

  it('validates the path parameters of every route that has them', () => {
    const missing = routes
      .filter((r) => r.path.includes(':'))
      .filter((r) => !r.handlers.some((h) => h.validates?.includes('params')))
      .map((r) => `${r.method} ${r.path}`);

    expect(missing).toEqual([]);
  });

  it('does not exempt a route that no longer exists', () => {
    const served = new Set(routes.map((r) => `${r.method} ${r.path}`));
    expect(Object.keys(BODY_EXEMPT).filter((key) => !served.has(key))).toEqual([]);
  });
});
