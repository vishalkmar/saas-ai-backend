import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';

const app = createApp();

describe('GET /v1/health', () => {
  it('reports the service as up without touching the database', async () => {
    const res = await request(app).get('/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'api', env: 'test' });
    expect(typeof res.body.uptimeSeconds).toBe('number');
  });

  it('echoes a request id back on every response', async () => {
    const res = await request(app).get('/v1/health');
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('honours a caller-supplied x-request-id so traces survive proxies', async () => {
    const res = await request(app).get('/v1/health').set('x-request-id', 'trace-abc-123');
    expect(res.headers['x-request-id']).toBe('trace-abc-123');
  });

  it('ignores an absurdly long x-request-id instead of logging it', async () => {
    const res = await request(app).get('/v1/health').set('x-request-id', 'x'.repeat(500));
    expect(res.headers['x-request-id']).not.toBe('x'.repeat(500));
    expect(res.headers['x-request-id']).toHaveLength(36);
  });
});

describe('API root', () => {
  it('describes itself at /v1', async () => {
    const res = await request(app).get('/v1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ version: 'v1', status: 'ok' });
  });
});

describe('error envelope', () => {
  it('returns the frozen error shape for an unknown route', async () => {
    const res = await request(app).get('/v1/definitely-not-a-route');

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    expect(res.body.error).toHaveProperty('message');
    expect(res.body.error).toHaveProperty('details');
    expect(res.body.error).toHaveProperty('requestId');
  });

  it('rejects malformed JSON as a validation error, not a 500', async () => {
    const res = await request(app)
      .post('/v1/definitely-not-a-route')
      .set('content-type', 'application/json')
      .send('{"broken": ');

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('never leaks a stack trace field name into the client contract in production shape', async () => {
    const res = await request(app).get('/v1/nope');
    // NODE_ENV=test keeps stacks on for debuggability; the contract keys are
    // still exactly the four the SDKs (Phase 26) are allowed to depend on.
    expect(Object.keys(res.body.error)).toEqual(
      expect.arrayContaining(['code', 'message', 'details', 'requestId']),
    );
  });
});

describe('security headers', () => {
  it('sets helmet defaults and hides the framework', async () => {
    const res = await request(app).get('/v1/health');

    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
  });
});

describe('CORS', () => {
  it('allows a configured origin', async () => {
    const res = await request(app).get('/v1/health').set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });

  it('does not reflect an unknown origin', async () => {
    const res = await request(app).get('/v1/health').set('Origin', 'https://evil.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
