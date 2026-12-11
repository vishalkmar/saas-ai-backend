import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeApiCall } from '../../src/lib/bot-http.js';
import { __allowLoopbackForTests } from '../../src/lib/url-guard.js';

let source;
let destination;
let base;
let other;
const received = [];
const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
beforeAll(async () => {
  __allowLoopbackForTests(true);
  destination = http.createServer((req, res) => {
    received.push({ destination: true, key: req.headers['x-api-key'] });
    res.end('{}');
  });
  other = await listen(destination);
  source = http.createServer((req, res) => {
    received.push({ path: req.url, key: req.headers['x-api-key'] });
    if (req.url === '/cross-origin') {
      res.writeHead(302, { location: `${other}/capture` });
      res.end();
    } else if (req.url === '/same-origin') {
      res.writeHead(302, { location: '/data' });
      res.end();
    } else if (req.url === '/slow') {
      res.writeHead(200);
      res.write('[');
    } else if (req.url === '/oversized') res.end('x'.repeat(300 * 1024));
    else {
      res.setHeader('content-type', 'application/json');
      res.end('{"name":"Clementina"}');
    }
  });
  base = await listen(source);
});
beforeEach(() => {
  received.length = 0;
});
afterAll(async () => {
  __allowLoopbackForTests(false);
  for (const server of [source, destination]) {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
});
const call = (path, signal) =>
  executeApiCall(
    { method: 'GET', url: `${base}${path}`, headers: [{ key: 'x-api-key', value: 'private-fixture-key' }] },
    {},
    { signal },
  );

describe('bounded authenticated API transport', () => {
  it('refuses a redirect to another origin before forwarding any secret', async () => {
    const result = await call('/cross-origin');
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('Cross-origin redirects are refused'),
    });
    expect(received).toEqual([{ path: '/cross-origin', key: 'private-fixture-key' }]);
    expect(JSON.stringify(result)).not.toContain('private-fixture-key');
  });
  it('allows a same-origin redirect and preserves the configured credential', async () => {
    expect(await call('/same-origin')).toMatchObject({ ok: true, body: { name: 'Clementina' } });
    expect(received.map((entry) => entry.path)).toEqual(['/same-origin', '/data']);
    expect(received[1].key).toBe('private-fixture-key');
  });
  it('honours a caller deadline while reading an unfinished response body', async () => {
    const started = Date.now();
    expect(await call('/slow', AbortSignal.timeout(150))).toMatchObject({ ok: false, status: null });
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it('does not contact the API after cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await call('/data', controller.signal)).toMatchObject({ ok: false });
    expect(received).toHaveLength(0);
  });
  it('refuses an oversized response before it can become model context', async () => {
    expect(await call('/oversized')).toMatchObject({ ok: false, body: null });
  });
});
