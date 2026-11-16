import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('alerts');

/**
 * Paging for the things nobody would otherwise notice (Phase 32, module 32.05).
 *
 * `ALERT_WEBHOOK_URL` takes any endpoint that accepts `{"text": "..."}` — a
 * Slack or Google Chat incoming webhook, or a Better Stack / PagerDuty bridge.
 * Unset, alerts are only logged, which is the right default for development and
 * the reason a launch checklist item exists (docs/operations.md).
 *
 * ## Throttled per fingerprint
 *
 * A database outage turns every request into a 500. Without a throttle that is
 * one message per request, the channel gets muted, and the next real alert is
 * missed. So each distinct problem (`fingerprint`) is sent at most once per
 * `ALERT_THROTTLE_MINUTES`, and the next message says how many were held back.
 *
 * Sending never throws and never blocks the caller for long: an alert about an
 * error must not become a second error.
 */

/** @type {Map<string, {lastSentAt: number, suppressed: number}>} */
const recent = new Map();
const SEND_TIMEOUT_MS = 5_000;

export function alertsEnabled() {
  return Boolean(env.ALERT_WEBHOOK_URL);
}

/**
 * @param {object} alert
 * @param {string} alert.fingerprint  what makes two alerts "the same problem"
 * @param {string} alert.title
 * @param {string} [alert.detail]
 * @param {'critical'|'warning'} [alert.severity]
 * @param {number} [now]
 * @returns {Promise<'sent'|'throttled'|'disabled'|'failed'>}
 */
export async function sendAlert({ fingerprint, title, detail, severity = 'critical' }, now = Date.now()) {
  const windowMs = env.ALERT_THROTTLE_MINUTES * 60_000;
  const seen = recent.get(fingerprint);

  if (seen && now - seen.lastSentAt < windowMs) {
    seen.suppressed += 1;
    return 'throttled';
  }

  const suppressed = seen?.suppressed ?? 0;
  recent.set(fingerprint, { lastSentAt: now, suppressed: 0 });

  // Bounded: fingerprints include error messages, and a flood of distinct
  // ones must not grow this map without limit.
  if (recent.size > 500) {
    for (const [key, value] of recent) {
      if (now - value.lastSentAt >= windowMs) recent.delete(key);
    }
  }

  if (!alertsEnabled()) {
    log.warn({ fingerprint, title, severity }, 'Alert (ALERT_WEBHOOK_URL not set — logged only)');
    return 'disabled';
  }

  const text = [
    `${severity === 'critical' ? '🔴' : '🟠'} [${env.NODE_ENV}${env.RELEASE ? ` ${env.RELEASE}` : ''}] ${title}`,
    detail,
    suppressed ? `(${suppressed} more like this in the last ${env.ALERT_THROTTLE_MINUTES} min)` : null,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const res = await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`alert webhook answered ${res.status}`);
    return 'sent';
  } catch (error) {
    log.error({ err: error, fingerprint }, 'Could not deliver an alert');
    return 'failed';
  }
}

/** Tests only. */
export function resetAlerts() {
  recent.clear();
}
