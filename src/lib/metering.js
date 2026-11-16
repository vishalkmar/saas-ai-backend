import { AsyncLocalStorage } from 'node:async_hooks';

import { createLogger } from './logger.js';
import { getTenantId } from './request-context.js';

const log = createLogger('metering');

/**
 * The seam between the libraries that spend money and the service that writes
 * it down (module 29.01).
 *
 * Every model call goes through `lib/llm.js` and every embedding through
 * `lib/embeddings.js`, so that is where tokens are counted — once, centrally,
 * instead of in each of the dozen services that call a model and would each
 * have to remember. But a library must not import a service, so the libraries
 * call `meter()` here and `usage.service.js` registers what that does.
 *
 * ## Whose usage is it
 *
 * The tenant comes from the request context, which every customer-facing path
 * already sets — dashboard requests, the widget, WhatsApp, email, the public
 * API, report runs. Background work that runs outside a request (ingestion)
 * names its tenant with `withMeteringTenant`.
 *
 * A call with no tenant at all — an admin previewing a template — is not a
 * customer's cost and is skipped.
 */

const scope = new AsyncLocalStorage();

/** @type {((event: object) => Promise<void>) | null} */
let sink = null;

/** Called once by `usage.service.js`. */
export function setMeterSink(fn) {
  sink = fn;
}

/**
 * Attribute everything metered inside `fn` to `tenantId`, without changing
 * how the database scopes queries — unlike a full request context.
 *
 * @template T
 * @param {string} tenantId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withMeteringTenant(tenantId, fn) {
  return scope.run({ tenantId }, fn);
}

export function meteringTenant() {
  return getTenantId() ?? scope.getStore()?.tenantId ?? null;
}

/**
 * Record something that cost money.
 *
 * Never throws and never delays the caller by more than handing the event
 * over: a metering failure must not fail the answer it was measuring.
 *
 * @param {{ kind: 'llm'|'embedding', model?: string, tokensIn?: number, tokensOut?: number, tokens?: number }} event
 */
export async function meter(event) {
  const tenantId = meteringTenant();
  if (!sink || !tenantId) return;

  try {
    await sink({ ...event, tenantId });
  } catch (error) {
    log.error({ err: error, kind: event.kind }, 'Could not meter a model call');
  }
}
