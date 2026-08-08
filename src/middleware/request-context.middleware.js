import { randomUUID } from 'node:crypto';

import { runWithContext } from '../lib/request-context.js';

/**
 * Opens the per-request AsyncLocalStorage context and stamps a request id.
 *
 * Must be mounted before every other middleware: the logger, the tenant
 * isolation layer and the audit logger all read from this context, and a
 * request that escapes it would run unscoped.
 *
 * An inbound `x-request-id` is honoured so a trace survives across Cloudflare
 * and any future service hop, but it is length-capped so a client cannot use it
 * to write arbitrary volumes into our logs.
 */
export function requestContext(req, res, next) {
  const inbound = req.get('x-request-id');
  const requestId = inbound && inbound.length <= 128 ? inbound : randomUUID();

  req.id = requestId;
  res.setHeader('x-request-id', requestId);

  runWithContext(
    {
      requestId,
      ip: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
      actorType: null,
      tenantId: null,
    },
    () => next(),
  );
}
