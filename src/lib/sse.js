import { createLogger } from './logger.js';

const log = createLogger('sse');

/**
 * Server-Sent Events (module 20.03).
 *
 * ## Why SSE and not WebSockets
 *
 * The traffic is one-directional: the client asks once over an ordinary POST
 * and the server talks until it is finished. A WebSocket would add a second
 * protocol, its own auth handshake, its own reconnect logic and its own
 * proxy problems, to carry a stream of text in one direction.
 *
 * SSE is an HTTP response that has not ended yet. The existing authentication
 * middleware, rate limits, tenant scoping and error handling all apply to it
 * unchanged, which is worth more than anything a socket would add here.
 *
 * ## The three things that break streaming in production
 *
 * 1. **Buffering proxies.** Nginx buffers a response by default and will hold
 *    the whole answer, delivering it in one lump — streaming that works
 *    perfectly on a laptop and not at all once deployed. `X-Accel-Buffering:
 *    no` turns it off.
 * 2. **Idle timeouts.** A load balancer closes a connection with no bytes on
 *    it. Retrieval plus a slow first token can be several seconds, so a comment
 *    line goes out on a timer to keep the connection alive.
 * 3. **Compression.** Middleware that gzips a response buffers it to do so.
 *    `Content-Encoding: identity` opts this response out.
 */

/** Keep-alive interval. Comfortably inside a typical 60s idle timeout. */
const HEARTBEAT_MS = 15_000;

/**
 * Turn an Express response into an event stream.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {{ send: (type: string, data: object) => boolean, close: () => void, signal: AbortSignal }}
 */
export function openEventStream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'content-encoding': 'identity',
  });

  // Some proxies will not forward a response until they have seen some of it.
  res.write(': open\n\n');
  res.flushHeaders?.();

  /*
   * The client going away is the signal to stop working.
   *
   * Without it, closing a tab mid-answer leaves the model generating tokens
   * nobody will read, on somebody's bill, until it finishes on its own.
   */
  const controller = new AbortController();
  let closed = false;

  const heartbeat = setInterval(() => {
    // A comment line: valid SSE, ignored by every client, enough to keep an
    // idle-timeout counter from firing.
    if (!closed) res.write(': ping\n\n');
  }, HEARTBEAT_MS);

  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    controller.abort();
  };

  req.on('close', () => {
    if (!closed) log.debug('Client closed the stream');
    finish();
  });
  res.on('error', finish);

  return {
    /** @returns {boolean} false once the client has gone. */
    send(type, data) {
      if (closed) return false;
      /*
       * `JSON.stringify` guarantees no raw newline reaches the wire — a newline
       * inside a `data:` line ends the event early and splits one message into
       * two malformed ones. Answers contain newlines constantly.
       */
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    },

    close() {
      if (closed) return;
      clearInterval(heartbeat);
      closed = true;
      res.end();
    },

    signal: controller.signal,
  };
}

/**
 * Report a failure that happened after the response had already started.
 *
 * The status line is long gone by then, so the normal error handler cannot do
 * its job: a 500 cannot be sent on a response that has already sent 200. The
 * client is told through the stream instead, which is the only channel left.
 */
export function sendStreamError(stream, error) {
  const expose = error?.expose === true || error?.status < 500;

  stream.send('error', {
    code: error?.code ?? 'STREAM_FAILED',
    message: expose ? error.message : 'The answer could not be completed.',
  });
  stream.close();
}
