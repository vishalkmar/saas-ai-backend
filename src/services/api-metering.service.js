import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordMeters } from './metering.service.js';
import { monthlyLimitReached, monthlyRoom } from './quota.service.js';

const log = createLogger('api-metering');

/**
 * Counting API calls (Phase 48.13).
 *
 * A row per request would be the busiest write in the system, so calls are
 * counted in memory — per workspace, key and minute — and written every few
 * seconds as one usage row per group (`API_CALLS`), together with the request
 * log used for "recent requests", error rates and latency. A failed write is
 * put back and tried again; on shutdown the buffer is written before exit.
 * A crash can lose at most the last few seconds of counts.
 *
 * The monthly allowance is checked from a per-workspace figure refreshed every
 * 30 seconds and counted down locally, so a request never waits on a sum.
 */

const FLUSH_MS = 5_000;
const ROOM_MS = 30_000;
const MAX_LOGS = 20_000;

/** @type {Map<string, { tenantId: string, apiKeyId: string|null, minute: string, count: number }>} */
let counts = new Map();
/** @type {Array<object>} */
let logs = [];
let timer = null;

/** @type {Map<string, { remaining: number, until: number, room: object }>} */
const rooms = new Map();

/**
 * Note one API request. Called when the response has been sent.
 *
 * @param {{ tenantId: string, apiKeyId?: string, method: string, route: string, status: number, durationMs: number, at?: Date, counted?: boolean }} request
 */
export function noteApiCall(request) {
  if (!request.tenantId) return;
  const at = request.at ?? new Date();
  if (request.counted !== false) {
    const minute = at.toISOString().slice(0, 16);
    const key = `${request.tenantId}|${request.apiKeyId ?? ''}|${minute}`;
    const entry = counts.get(key) ?? { tenantId: request.tenantId, apiKeyId: request.apiKeyId ?? null, minute, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }

  if (logs.length < MAX_LOGS) {
    logs.push({
      tenantId: request.tenantId,
      apiKeyId: request.apiKeyId ?? null,
      method: request.method,
      route: String(request.route).slice(0, 200),
      status: request.status,
      durationMs: Math.max(0, Math.round(request.durationMs)),
      at,
    });
  }

  const room = rooms.get(request.tenantId);
  if (room && request.counted !== false) room.remaining -= 1;
}

/** Write what has been counted. Safe to call at any time; never throws. */
export async function flushApiMetering() {
  const batch = counts;
  const batchLogs = logs;
  counts = new Map();
  logs = [];
  if (batch.size === 0 && batchLogs.length === 0) return { calls: 0, logs: 0 };

  const events = [...batch.values()].map((entry) => ({
    tenantId: entry.tenantId,
    metric: 'API_CALLS',
    quantity: entry.count,
    feature: 'API',
    channel: 'api',
    ...(entry.apiKeyId ? { actorType: 'API_KEY', actorId: entry.apiKeyId } : {}),
    occurredAt: new Date(`${entry.minute}:00Z`),
  }));
  const written = await recordMeters(events);
  if (written !== events.length && written === 0) {
    // Nothing went in: keep the counts for the next try.
    for (const [key, entry] of batch) {
      const current = counts.get(key);
      counts.set(key, current ? { ...current, count: current.count + entry.count } : entry);
    }
    log.warn({ groups: events.length }, 'API call counts could not be written; they will be retried');
  }

  if (batchLogs.length) {
    await runAsSystem('write the API request log', () => prisma.apiRequestLog.createMany({ data: batchLogs })).catch((error) =>
      log.warn({ err: error, rows: batchLogs.length }, 'Could not write the API request log'),
    );
  }
  return { calls: events.reduce((sum, event) => sum + event.quantity, 0), logs: batchLogs.length };
}

/** Start writing counts every few seconds (the API server). */
export function startApiMetering() {
  if (timer) return;
  timer = setInterval(() => {
    flushApiMetering().catch((error) => log.error({ err: error }, 'API metering flush failed'));
  }, FLUSH_MS);
  timer.unref?.();
}

export async function stopApiMetering() {
  if (timer) clearInterval(timer);
  timer = null;
  await flushApiMetering();
}

/**
 * Refuse a request when the month's API calls are used up on a plan that
 * stops at the limit. Refreshed from the ledger every 30 seconds, counted
 * down per request in between.
 *
 * @param {string} tenantId
 */
export async function assertApiAllowance(tenantId) {
  let room = rooms.get(tenantId);
  if (!room || room.until < Date.now()) {
    const fresh = await monthlyRoom(tenantId, 'api_calls_per_period');
    // Calls counted but not yet written still count.
    const pending = [...counts.values()].filter((entry) => entry.tenantId === tenantId).reduce((sum, entry) => sum + entry.count, 0);
    room = { remaining: fresh.remaining - pending, until: Date.now() + ROOM_MS, room: fresh };
    if (rooms.size > 10_000) rooms.clear();
    rooms.set(tenantId, room);
  }
  if (room.remaining <= 0) throw monthlyLimitReached('api_calls_per_period', { ...room.room, used: room.room.limit.value });
}

/** Forget cached allowances (tests, or after a plan change). */
export function forgetApiAllowance(tenantId) {
  if (tenantId) rooms.delete(tenantId);
  else rooms.clear();
}

/** Request logs older than a week are removed (daily). */
export async function purgeApiRequestLogs({ now = new Date(), days = 7 } = {}) {
  const { count } = await runAsSystem('purge API request logs', () =>
    prisma.apiRequestLog.deleteMany({ where: { at: { lt: new Date(now.getTime() - days * 86_400_000) } } }),
  );
  return { purged: count };
}
