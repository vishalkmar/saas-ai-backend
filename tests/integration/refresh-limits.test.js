import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it } from 'vitest';

/**
 * Keeping a session alive is not signing in (2026-12-22). Everybody behind one
 * office address used to share twenty refreshes per quarter hour, and the next
 * page load signed them out for fifteen minutes.
 */
process.env.RATE_LIMITS_IN_TESTS = 'true';
const { createApp } = await import('../../src/app.js');
const app = createApp();

const refresh = (token) =>
  request(app).post('/v1/auth/refresh').set('Origin', 'http://localhost:5173').set('Cookie', `refresh_token=${token}`).send({});

describe('session refresh limits', () => {
  it('lets forty colleagues on one address reload, each with their own session', async () => {
    const codes = [];
    for (let person = 0; person < 40; person += 1) codes.push((await refresh(`${randomUUID()}.secret`)).status);
    // Their tokens are made up here, so the answer is "not signed in" — never "slow down".
    expect(codes.filter((code) => code === 429)).toEqual([]);
  });

  it('still stops one session from hammering it', async () => {
    const session = `${randomUUID()}.secret`;
    let last = 0;
    for (let i = 0; i < 125; i += 1) last = (await refresh(session)).status;
    expect(last).toBe(429);
  });
});
