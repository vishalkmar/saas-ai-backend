import { assertApiAllowance, noteApiCall } from '../services/api-metering.service.js';

/**
 * Phase 48.13: every API-key request is counted once its response is sent —
 * with its route pattern (never the URL), status and duration. Requests the
 * platform refused for a plan limit (402) or a rate limit (429) are logged but
 * not counted against the allowance.
 */
export function meterApiCall(req, res, next) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    if (req.auth?.kind !== 'api_key') return;
    noteApiCall({
      tenantId: req.auth.tenantId,
      apiKeyId: req.auth.apiKeyId,
      method: req.method,
      route: `${req.baseUrl ?? ''}${req.route?.path ?? ''}` || 'unknown',
      status: res.statusCode,
      durationMs: Number(process.hrtime.bigint() - started) / 1e6,
      counted: res.statusCode !== 402 && res.statusCode !== 429,
    });
  });
  next();
}

/** Phase 48.13: the month's API calls, on plans that stop at the limit. */
export async function apiAllowance(req, _res, next) {
  try {
    if (req.auth?.kind === 'api_key') await assertApiAllowance(req.auth.tenantId);
    next();
  } catch (error) {
    next(error);
  }
}
