/**
 * "A subscription row was written" (Phase 48.1).
 *
 * Caches keyed on a tenant's subscription — the usage month anchor today, the
 * entitlements in Phase 48.4 — must forget it when the subscription changes.
 * Sixteen places write subscriptions; asking each to remember would be sixteen
 * chances to forget, so the Prisma client reports every write here instead
 * (see `lib/prisma.js`), and caches subscribe.
 *
 * A write inside a transaction that later rolls back still clears the caches.
 * That costs one extra read, never a wrong answer.
 */

/** @type {Set<() => void>} */
const listeners = new Set();

/** @param {() => void} listener */
export function onSubscriptionWrite(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscriptionWritten() {
  for (const listener of listeners) listener();
}

const WRITES = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);

/**
 * @template {import('@prisma/client').PrismaClient} T
 * @param {T} client
 * @returns {T}
 */
export function subscriptionEventsExtension(client) {
  return client.$extends({
    name: 'subscription-events',
    query: {
      subscription: {
        async $allOperations({ operation, args, query }) {
          const result = await query(args);
          if (WRITES.has(operation)) subscriptionWritten();
          return result;
        },
      },
    },
  });
}
