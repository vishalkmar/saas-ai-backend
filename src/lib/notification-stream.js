import { createLogger } from './logger.js';

const log = createLogger('notification-stream');

/**
 * Real-time notification delivery (module 11.04).
 *
 * ## SSE, not WebSockets
 *
 * The traffic here is **one-way**: the server tells a browser something
 * happened. WebSockets buy bidirectional framing that nothing in this feature
 * uses, and cost a second protocol, a second auth path, and a connection that
 * proxies and load balancers treat differently from HTTP.
 *
 * Server-Sent Events are an HTTP response that never ends. They inherit the
 * cookie, the CORS policy and the auth middleware already in place, survive a
 * proxy that only understands HTTP, and reconnect on their own — `EventSource`
 * retries automatically, which is a meaningful amount of client code not
 * written.
 *
 * The one real limitation is the six-connection-per-origin cap in HTTP/1.1. It
 * matters for a customer with seven tabs open; it does not matter behind
 * HTTP/2, which is what production terminates on.
 *
 * ## The stream is never the source of truth
 *
 * Every notification is a database row before it is ever published here. A
 * browser that is disconnected, asleep or behind a proxy that buffers loses
 * nothing — it sees the row on its next fetch. That is why this module is
 * allowed to be as simple as it is: dropping a message is not a correctness
 * problem.
 *
 * ## In-process only, deliberately
 *
 * Subscribers live in a Map in this process. With more than one API instance, a
 * browser connected to instance A does not receive an event emitted on instance
 * B — until it refetches, which it does. Making this cross-instance means Redis
 * pub/sub, and that is worth adding when there is a second instance, not before.
 * `describeStream()` reports the state so the limitation is visible rather than
 * assumed.
 */

/** @type {Map<string, Set<{write: Function, id: number}>>} */
const subscribers = new Map();

let nextId = 1;

/** Total connections, for the health endpoint. */
export function describeStream() {
  let connections = 0;
  for (const set of subscribers.values()) connections += set.size;
  return { channels: subscribers.size, connections, crossInstance: false };
}

/**
 * Attach a client.
 *
 * @param {string} channel  `admin:<id>` or `tenant-user:<id>`
 * @param {(chunk: string) => void} write
 * @returns {() => void} call to detach
 */
export function subscribe(channel, write) {
  const client = { write, id: nextId++ };

  if (!subscribers.has(channel)) subscribers.set(channel, new Set());
  subscribers.get(channel).add(client);

  log.debug({ channel, connections: subscribers.get(channel).size }, 'Stream subscriber attached');

  return () => {
    const set = subscribers.get(channel);
    if (!set) return;

    set.delete(client);
    // Drop the empty Set rather than leaving it. A long-lived process
    // accumulating one entry per user who ever connected is a slow leak.
    if (set.size === 0) subscribers.delete(channel);
  };
}

/**
 * Send to everyone on a channel.
 *
 * Failures are swallowed per client: a socket that died between the check and
 * the write is normal, and one dead connection must not stop the others being
 * told.
 *
 * @param {string} channel
 * @param {object} data
 */
export function publish(channel, data) {
  const set = subscribers.get(channel);
  if (!set || set.size === 0) return 0;

  const frame = `event: notification\ndata: ${JSON.stringify(data)}\n\n`;
  let sent = 0;

  for (const client of set) {
    try {
      client.write(frame);
      sent += 1;
    } catch (error) {
      log.debug({ err: error, channel }, 'Dropping a dead stream subscriber');
      set.delete(client);
    }
  }

  return sent;
}

/**
 * A comment frame, sent periodically.
 *
 * Not decoration. An idle connection is closed by intermediate proxies — nginx
 * at 60s by default, many cloud load balancers sooner — and the client then
 * reconnects, which works but produces a reconnect storm on a quiet system.
 * A colon-prefixed line is ignored by `EventSource` and keeps the connection
 * counted as active.
 */
export function heartbeat(channel) {
  const set = subscribers.get(channel);
  if (!set) return;

  for (const client of set) {
    try {
      client.write(': keep-alive\n\n');
    } catch {
      set.delete(client);
    }
  }
}

/** Test seam. */
export function clearSubscribers() {
  subscribers.clear();
}
