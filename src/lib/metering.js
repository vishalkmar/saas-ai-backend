import { AsyncLocalStorage } from 'node:async_hooks';

import { createLogger } from './logger.js';
import { getContext, getTenantId } from './request-context.js';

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

/**
 * Everything a usage row can say about where it came from (Phase 48.1).
 *
 * @typedef {object} MeteringContext
 * @property {string} [tenantId]
 * @property {string} [agentId]
 * @property {string} [feature]       a `UsageFeature`
 * @property {string} [channel]
 * @property {string} [actorType]     a `UsageActor`
 * @property {string} [actorId]
 * @property {string} [resourceType]
 * @property {string} [resourceId]
 */

/** @type {((event: object) => Promise<void>) | null} */
let sink = null;

/** Called once by `usage.service.js`. */
export function setMeterSink(fn) {
  sink = fn;
}

/**
 * Attribute everything metered inside `fn` to this context, merged over any
 * context already in force — so an agent named by an outer caller survives an
 * inner one that only names the feature. Database scoping is not changed.
 *
 * @template T
 * @param {MeteringContext} context
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withMetering(context, fn) {
  const outer = scope.getStore() ?? {};
  const merged = { ...outer };
  for (const [key, value] of Object.entries(context)) if (value !== undefined && value !== null) merged[key] = value;
  return scope.run(merged, fn);
}

/**
 * @template T
 * @param {string} tenantId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withMeteringTenant(tenantId, fn) {
  return withMetering({ tenantId }, fn);
}

/**
 * An async iterable whose every step runs inside `context`.
 *
 * An async generator resumes in whatever context its consumer is in, so
 * wrapping the call that creates it is not enough: each `next()` has to be.
 *
 * @template T
 * @param {MeteringContext} context
 * @param {AsyncIterable<T>} iterable
 * @returns {AsyncGenerator<T>}
 */
export async function* meteredIterator(context, iterable) {
  const iterator = iterable[Symbol.asyncIterator]();
  let finished = false;
  try {
    while (true) {
      const step = await withMetering(context, () => iterator.next());
      if (step.done) {
        finished = true;
        return step.value;
      }
      yield step.value;
    }
  } finally {
    // The consumer stopped early (a client hung up): let the inner one clean up.
    if (!finished) await withMetering(context, async () => iterator.return?.());
  }
}

/** Request actor types as usage actors. Staff working in a workspace are not its usage. */
const REQUEST_ACTORS = { TENANT_USER: 'MEMBER', API_KEY: 'API_KEY', END_USER: 'END_USER', SYSTEM: 'SYSTEM' };

/**
 * The context in force: the metering scope, over the request's tenant and
 * actor when there is a request. An end customer is recorded as `END_USER`
 * with no id: usage rows never identify the people a workspace serves.
 *
 * @returns {MeteringContext & { tenantId: string|null }}
 */
export function meteringContext() {
  const store = scope.getStore() ?? {};
  const request = getContext();
  const requestActor = REQUEST_ACTORS[request?.actorType] ?? null;
  return {
    actorType: requestActor ?? undefined,
    actorId: requestActor && requestActor !== 'END_USER' ? (request?.actorId ?? undefined) : undefined,
    ...store,
    tenantId: getTenantId() ?? store.tenantId ?? null,
  };
}

export function meteringTenant() {
  return meteringContext().tenantId;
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
  const context = meteringContext();
  if (!sink || !context.tenantId) return;

  try {
    await sink({ ...context, ...event, tenantId: context.tenantId });
  } catch (error) {
    log.error({ err: error, kind: event.kind }, 'Could not meter a model call');
  }
}
