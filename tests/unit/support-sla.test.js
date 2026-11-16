import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { activeDeadline, slaDeadlines, SLA_TARGETS, slaState } from '../../src/config/support-sla.js';
import { statusChange, TRANSITIONS } from '../../src/services/support.service.js';

/**
 * Phase 31, module 31.03 — the SLA clocks.
 *
 * Pure arithmetic over the ticket's fields: no database. The lifecycle with a
 * database is in `tests/integration/support.test.js`.
 */

const HOUR = 3_600_000;
const T0 = new Date('2026-11-16T09:00:00Z');
const at = (hours) => new Date(T0.getTime() + hours * HOUR);

const ticket = (overrides = {}) => ({
  status: 'OPEN',
  createdAt: T0,
  ...slaDeadlines(T0, 'standard', 'NORMAL'),
  firstResponseAt: null,
  resolvedAt: null,
  slaPausedAt: null,
  ...overrides,
});

describe('deadlines', () => {
  it('sets both clocks from the tier and priority', () => {
    expect(slaDeadlines(T0, 'standard', 'NORMAL')).toEqual({
      firstResponseDueAt: at(24),
      resolutionDueAt: at(120),
    });
    expect(slaDeadlines(T0, 'priority', 'URGENT')).toEqual({
      firstResponseDueAt: at(1),
      resolutionDueAt: at(8),
    });
  });

  it('is never slower on the priority tier', () => {
    for (const p of ['LOW', 'NORMAL', 'HIGH', 'URGENT']) {
      expect(SLA_TARGETS.priority[p].firstResponseHours).toBeLessThan(
        SLA_TARGETS.standard[p].firstResponseHours,
      );
      expect(SLA_TARGETS.priority[p].resolutionHours).toBeLessThan(SLA_TARGETS.standard[p].resolutionHours);
    }
  });

  it('runs the first-response clock first, then resolution, and none once resolved or paused', () => {
    expect(activeDeadline(ticket())).toEqual(at(24));
    expect(activeDeadline(ticket({ firstResponseAt: at(2) }))).toEqual(at(120));
    expect(activeDeadline(ticket({ status: 'RESOLVED' }))).toBeNull();
    expect(activeDeadline(ticket({ slaPausedAt: at(3) }))).toBeNull();
  });
});

describe('where a ticket stands', () => {
  it('is on track, then at risk in the last quarter, then breached', () => {
    expect(slaState(ticket(), at(1)).state).toBe('on_track');
    expect(slaState(ticket(), at(19)).state).toBe('at_risk');
    expect(slaState(ticket(), at(25))).toMatchObject({ state: 'breached', phase: 'first_response' });
  });

  it('remembers whether a finished ticket met its promise', () => {
    expect(slaState(ticket({ status: 'RESOLVED', firstResponseAt: at(1), resolvedAt: at(10) })).state).toBe(
      'met',
    );
    expect(slaState(ticket({ status: 'CLOSED', firstResponseAt: at(30), resolvedAt: at(40) })).state).toBe(
      'breached',
    );
  });

  it('reports a ticket waiting on the customer as paused', () => {
    expect(slaState(ticket({ status: 'WAITING_ON_CUSTOMER', slaPausedAt: at(2) })).state).toBe('paused');
  });
});

describe('status changes move the clocks', () => {
  it('pauses on waiting, and pushes resolution back by the wait when the customer answers', () => {
    const waiting = {
      ...ticket({ firstResponseAt: at(1) }),
      ...statusChange(ticket({ firstResponseAt: at(1) }), 'WAITING_ON_CUSTOMER', at(2)),
    };
    expect(waiting).toMatchObject({ slaPausedAt: at(2), slaDueAt: null });

    const resumed = statusChange(waiting, 'OPEN', at(50));
    expect(resumed).toMatchObject({ slaPausedAt: null, resolutionDueAt: at(120 + 48), slaDueAt: at(168) });
  });

  it('stamps resolution, and clears it again on a reopen', () => {
    expect(statusChange(ticket(), 'RESOLVED', at(5))).toMatchObject({ resolvedAt: at(5), slaDueAt: null });
    expect(statusChange(ticket({ status: 'RESOLVED', resolvedAt: at(5) }), 'OPEN', at(6))).toMatchObject({
      resolvedAt: null,
    });
  });

  it('treats closed as final', () => {
    expect(TRANSITIONS.CLOSED).toEqual([]);
    for (const [from, to] of Object.entries(TRANSITIONS)) expect(to).not.toContain(from);
  });
});

describe('docs/support-sla.md', () => {
  it('states the same hours as the code', () => {
    const doc = readFileSync(new URL('../../docs/support-sla.md', import.meta.url), 'utf8');

    for (const [tier, priorities] of Object.entries(SLA_TARGETS)) {
      for (const [priority, target] of Object.entries(priorities)) {
        const row = new RegExp(
          `\\|\\s*${tier}\\s*\\|\\s*${priority}\\s*\\|\\s*${target.firstResponseHours} h\\s*\\|\\s*${target.resolutionHours} h\\s*\\|`,
          'i',
        );
        expect(doc, `${tier} ${priority}`).toMatch(row);
      }
    }
  });
});
