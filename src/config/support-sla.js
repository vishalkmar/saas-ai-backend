/**
 * The support SLA (module 31.03). `docs/support-sla.md` is the customer-facing
 * statement of the same table; a test keeps the two in step.
 *
 * ## Two clocks
 *
 * - **First response** — from the ticket being raised to the first public
 *   reply from staff. An internal note is not a response; the customer cannot
 *   see it.
 * - **Resolution** — from the ticket being raised to staff marking it resolved.
 *   It stops while the ticket is *waiting on the customer* and is pushed back by
 *   however long that took: a ticket must not breach because the customer went
 *   on holiday before answering our question.
 *
 * ## Calendar hours
 *
 * Targets are in elapsed hours, around the clock, not business hours. It is
 * the simpler promise to keep and to check, and an URGENT ticket ("the agent is
 * down on our website") does not wait for Monday. If support moves to business
 * hours, this is the one file that changes — `dueAt()` is the only consumer.
 *
 * ## Tiers
 *
 * The `priority_support` plan flag (Phase 5) selects the faster tier. The tier
 * is recorded on the ticket when it is raised, so a plan change later does not
 * rewrite a promise already made.
 */

const HOUR = 3_600_000;

/** @type {Record<'standard'|'priority', Record<'LOW'|'NORMAL'|'HIGH'|'URGENT', { firstResponseHours: number, resolutionHours: number }>>} */
export const SLA_TARGETS = Object.freeze({
  standard: {
    URGENT: { firstResponseHours: 4, resolutionHours: 24 },
    HIGH: { firstResponseHours: 8, resolutionHours: 72 },
    NORMAL: { firstResponseHours: 24, resolutionHours: 120 },
    LOW: { firstResponseHours: 48, resolutionHours: 240 },
  },
  priority: {
    URGENT: { firstResponseHours: 1, resolutionHours: 8 },
    HIGH: { firstResponseHours: 4, resolutionHours: 24 },
    NORMAL: { firstResponseHours: 8, resolutionHours: 72 },
    LOW: { firstResponseHours: 24, resolutionHours: 120 },
  },
});

/** A resolved ticket the customer has not reopened is closed after this. */
export const AUTO_CLOSE_AFTER_DAYS = 7;

/**
 * @param {Date} from
 * @param {'standard'|'priority'} tier
 * @param {'LOW'|'NORMAL'|'HIGH'|'URGENT'} priority
 */
export function slaDeadlines(from, tier, priority) {
  const target = SLA_TARGETS[tier]?.[priority] ?? SLA_TARGETS.standard.NORMAL;
  return {
    firstResponseDueAt: new Date(from.getTime() + target.firstResponseHours * HOUR),
    resolutionDueAt: new Date(from.getTime() + target.resolutionHours * HOUR),
  };
}

/**
 * Which deadline is running, for the queue to sort on.
 *
 * Before the first response, that one; after it, resolution; while paused or
 * once resolved, none.
 */
export function activeDeadline(ticket) {
  if (['RESOLVED', 'CLOSED'].includes(ticket.status) || ticket.slaPausedAt) return null;
  if (!ticket.firstResponseAt) return ticket.firstResponseDueAt ?? null;
  return ticket.resolutionDueAt ?? null;
}

/**
 * Where a ticket stands against its SLA, for both screens.
 *
 * @returns {{ state: 'met'|'on_track'|'at_risk'|'breached'|'paused', dueAt: Date|null, phase: 'first_response'|'resolution'|null }}
 */
export function slaState(ticket, now = new Date()) {
  if (ticket.slaPausedAt) return { state: 'paused', dueAt: null, phase: 'resolution' };

  if (['RESOLVED', 'CLOSED'].includes(ticket.status)) {
    const late =
      (ticket.firstResponseDueAt &&
        ticket.firstResponseAt &&
        ticket.firstResponseAt > ticket.firstResponseDueAt) ||
      (ticket.resolutionDueAt && ticket.resolvedAt && ticket.resolvedAt > ticket.resolutionDueAt);
    return { state: late ? 'breached' : 'met', dueAt: null, phase: null };
  }

  const phase = ticket.firstResponseAt ? 'resolution' : 'first_response';
  const dueAt = activeDeadline(ticket);
  if (!dueAt) return { state: 'on_track', dueAt: null, phase };

  const remaining = dueAt.getTime() - now.getTime();
  if (remaining < 0) return { state: 'breached', dueAt, phase };

  // "At risk" in the last quarter of the window, so the queue can warn before
  // the breach rather than report it.
  const started = ticket.createdAt?.getTime?.() ?? now.getTime();
  const window = dueAt.getTime() - started;
  return { state: remaining < window / 4 ? 'at_risk' : 'on_track', dueAt, phase };
}
