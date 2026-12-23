/**
 * The event catalog (module 11.01).
 *
 * Every internal event this platform emits, in one place. Same shape as
 * `feature-flags.js` and `email-templates.js`, for the same reason: a test
 * asserts every key here appears in `docs/events.md`, so the catalog and the
 * documentation cannot drift.
 *
 * ## What an event is, and what it is not
 *
 * An event is **a statement that something happened**, past tense, with the
 * facts needed to describe it. It is not an instruction to send anything. The
 * emitter says `billing.payment_succeeded`; the notification service decides
 * who hears about it and through which channels, and that decision is
 * configurable without touching the code that emits.
 *
 * That separation is why an event carries `payload` rather than a rendered
 * message: the same event becomes an in-app line, an email, and a webhook body
 * with three different shapes.
 *
 * ## Scope
 *
 * `ADMIN` — internal staff. `TENANT` — the customer's own people.
 * `BOTH` — genuinely both, and each side sees different wording.
 *
 * Getting this wrong leaks: a `TENANT`-scoped event that says `ADMIN` puts a
 * customer's business in the internal feed, and the reverse puts internal
 * commentary in front of a customer.
 *
 * ## Channels
 *
 * `IN_APP` — a row in the bell menu. `EMAIL` — goes through the Phase 10
 * pipeline, which owns suppression and retries. `WEBHOOK` — signed POST to a
 * tenant's endpoint, tenant-scoped events only.
 *
 * `digestible: true` means the email is **batched** rather than sent
 * immediately. The in-app notification still appears at once — what is deferred
 * is the interruption, not the information.
 */

/** @type {Record<string, object>} */
export const EVENTS = {
  // ------------------------------------------------------------------ leads
  'lead.submitted': {
    scope: 'ADMIN',
    level: 'INFO',
    channels: ['IN_APP', 'EMAIL'],
    digestible: false,
    description: 'Somebody filled in the public enquiry form.',
    title: (p) => `New lead: ${p.companyName}`,
    body: (p) => `${p.contactName} <${p.email}>${p.planInterest ? ` · interested in ${p.planInterest}` : ''}`,
    link: (p) => `/admin/leads/${p.leadId}`,
  },

  // -------------------------------------------------------------- contracts
  'contract.sent': {
    scope: 'ADMIN',
    level: 'INFO',
    channels: ['IN_APP'],
    digestible: true,
    description: 'A contract was issued for signature.',
    title: (p) => `Contract sent: ${p.contractNumber}`,
    body: (p) => `To ${p.signerEmail} for ${p.companyName}`,
    link: (p) => `/admin/contracts/${p.contractId}`,
  },

  'contract.signed': {
    scope: 'ADMIN',
    level: 'SUCCESS',
    channels: ['IN_APP', 'EMAIL'],
    digestible: false,
    description: 'A customer signed. Somebody needs to activate the workspace.',
    title: (p) => `Contract signed: ${p.companyName}`,
    body: (p) => `${p.contractNumber} signed by ${p.signerName}`,
    link: (p) => `/admin/contracts/${p.contractId}`,
  },

  // --------------------------------------------------------------- accounts
  'tenant.signed_up': {
    scope: 'ADMIN',
    level: 'INFO',
    channels: ['IN_APP'],
    digestible: true,
    description: 'A workspace was created from the website sign-up, on the Free plan (Phase 48.7).',
    title: (p) => `New sign-up: ${p.tenantName}`,
    body: (p) => `${p.ownerEmail} started on ${p.planName}.`,
    link: (p) => `/admin/customers/${p.tenantId}`,
  },

  'tenant.activated': {
    scope: 'BOTH',
    level: 'SUCCESS',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: false,
    description: 'A workspace went live.',
    title: (p, side) => (side === 'ADMIN' ? `Activated: ${p.tenantName}` : 'Your workspace is live'),
    body: (p, side) =>
      side === 'ADMIN'
        ? `${p.tenantName} on ${p.planName}`
        : `You are on the ${p.planName} plan. Start by training your first agent.`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/customers/${p.tenantId}` : '/app'),
  },

  'tenant.suspended': {
    scope: 'BOTH',
    level: 'CRITICAL',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: false,
    description: 'A workspace lost access.',
    title: (p, side) =>
      side === 'ADMIN' ? `Suspended: ${p.tenantName}` : 'Your workspace has been suspended',
    body: (p) => p.reason,
    link: (p, side) => (side === 'ADMIN' ? `/admin/customers/${p.tenantId}` : '/app/billing'),
  },

  // ---------------------------------------------------------------- billing
  'billing.payment_succeeded': {
    scope: 'BOTH',
    level: 'SUCCESS',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: true,
    description: 'An invoice was settled.',
    title: (p, side) => (side === 'ADMIN' ? `Payment received: ${p.tenantName}` : 'Payment received'),
    body: (p) => `${p.invoiceNumber} · ${money(p.amountMinor, p.currency)}`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/payments` : '/app/invoices'),
  },

  'billing.payment_failed': {
    scope: 'BOTH',
    level: 'WARNING',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: false,
    description: 'A charge did not go through. The email is sent by the dunning sequence.',
    title: (p, side) =>
      side === 'ADMIN' ? `Payment failed: ${p.tenantName}` : 'We could not take your payment',
    body: (p) => `${p.invoiceNumber} · ${money(p.amountMinor, p.currency)} · attempt ${p.attempt}`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/payments` : '/app/invoices'),
  },

  'billing.invoice_overdue': {
    scope: 'BOTH',
    level: 'WARNING',
    channels: ['IN_APP'],
    digestible: true,
    description: 'An invoice passed its due date.',
    title: (p, side) => (side === 'ADMIN' ? `Overdue: ${p.tenantName}` : 'An invoice is overdue'),
    body: (p) => `${p.invoiceNumber} · ${money(p.amountMinor, p.currency)}`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/payments` : '/app/invoices'),
  },

  // ----------------------------------------------------------- subscriptions
  'subscription.plan_changed': {
    scope: 'BOTH',
    level: 'INFO',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: true,
    description: 'A plan change was applied or scheduled.',
    title: (p, side) => (side === 'ADMIN' ? `Plan ${p.direction}: ${p.tenantName}` : 'Your plan has changed'),
    body: (p) =>
      p.effectiveAt ? `Moving to ${p.planName} on ${formatDate(p.effectiveAt)}` : `Now on ${p.planName}`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/customers/${p.tenantId}` : '/app/billing'),
  },

  'subscription.expiring': {
    scope: 'BOTH',
    level: 'WARNING',
    channels: ['IN_APP'],
    digestible: true,
    description: 'A subscription renews or ends soon.',
    title: (p, side) =>
      side === 'ADMIN' ? `Renewing soon: ${p.tenantName}` : 'Your subscription renews soon',
    body: (p) => `${p.planName} · ${formatDate(p.renewsAt)}`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/customers/${p.tenantId}` : '/app/billing'),
  },

  'subscription.cancelled': {
    scope: 'ADMIN',
    level: 'WARNING',
    channels: ['IN_APP', 'EMAIL'],
    digestible: false,
    description: 'A customer cancelled. Somebody should know before the renewal does not happen.',
    title: (p) => `Cancelled: ${p.tenantName}`,
    body: (p) => `${p.planName} · ends ${formatDate(p.endsAt)} · ${p.reason ?? 'no reason given'}`,
    link: (p) => `/admin/customers/${p.tenantId}`,
  },

  // ------------------------------------------------------------------ usage
  'usage.quota_requested': {
    scope: 'ADMIN',
    level: 'INFO',
    channels: ['IN_APP'],
    digestible: true,
    description: 'A workspace asked for a higher limit (Phase 48.16).',
    title: (p) => `Limit request: ${p.tenantName}`,
    body: (p) => `${p.limitLabel}: asked for ${Number(p.requested).toLocaleString('en-IN')}.`,
    link: () => '/admin/quota-requests',
  },

  'usage.quota_request_decided': {
    scope: 'TENANT',
    level: 'INFO',
    channels: ['IN_APP'],
    digestible: false,
    description: 'Staff decided a workspace’s request for a higher limit (Phase 48.16).',
    title: (p) => (p.approved ? `${p.limitLabel} raised` : `${p.limitLabel} request declined`),
    body: (p) =>
      p.approved
        ? `Your limit is now ${p.granted === null ? 'unlimited' : Number(p.granted).toLocaleString('en-IN')}.${p.note ? ` ${p.note}` : ''}`
        : p.note ?? 'The request was declined.',
    link: () => '/app/usage/requests',
  },

  'usage.alarm': {
    scope: 'TENANT',
    level: 'WARNING',
    channels: ['IN_APP', 'EMAIL'],
    digestible: false,
    description: 'One of the workspace’s alarms went off (Phase 48.14). Once per change into ALARM.',
    title: (p) => `Alarm: ${p.alarmName}`,
    body: (p) => `Now ${p.valueText}, ${p.comparator} your threshold of ${p.thresholdText}.`,
    link: () => '/app/usage/monitoring',
  },

  'usage.quota_warning': {
    scope: 'TENANT',
    level: 'WARNING',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: false,
    description: 'A tenant is approaching a plan limit.',
    title: (p) => `You have used ${p.percentUsed}% of your ${p.metricLabel}`,
    body: (p) =>
      p.overagePriced
        ? 'Going over is charged at the plan’s overage rate.'
        : 'Going over is not charged — the limit simply applies.',
    link: () => '/app/usage',
  },

  'usage.quota_exceeded': {
    scope: 'BOTH',
    level: 'CRITICAL',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: false,
    description: 'A plan limit was passed.',
    title: (p, side) =>
      side === 'ADMIN' ? `Quota exceeded: ${p.tenantName}` : `You are over your ${p.metricLabel}`,
    body: (p) => `${p.used} against a limit of ${p.included}`,
    link: (p, side) => (side === 'ADMIN' ? `/admin/usage` : '/app/usage'),
  },

  'usage.margin_low': {
    scope: 'ADMIN',
    level: 'WARNING',
    channels: ['IN_APP'],
    digestible: false,
    description: 'A tenant’s projected margin this month fell below the alert level.',
    title: (p) => `Low margin: ${p.tenantName}`,
    body: (p) => `Projected ${p.marginPct}% this month, below the ${p.thresholdPct}% threshold`,
    link: () => '/admin/usage',
  },

  'usage.storage_drift': {
    scope: 'ADMIN',
    level: 'WARNING',
    channels: ['IN_APP'],
    digestible: false,
    description: 'A workspace’s stored total moved by more than 1% when re-measured overnight (Phase 48.3).',
    title: () => 'Storage figures were corrected',
    body: (p) =>
      `A workspace's storage was ${Math.round(p.before / 1_048_576)} MB and measured ${Math.round(p.after / 1_048_576)} MB overnight. Something stores files without recording them.`,
    link: () => '/admin/usage',
  },

  // ---------------------------------------------------------------- support
  'support.ticket_raised': {
    scope: 'ADMIN',
    level: 'INFO',
    channels: ['IN_APP', 'EMAIL'],
    digestible: false,
    description: 'A customer opened a ticket.',
    title: (p) => `New ticket: ${p.subject}`,
    body: (p) => `${p.tenantName} · ${p.priority}`,
    link: (p) => `/admin/tickets/${p.ticketId}`,
  },

  'support.ticket_customer_replied': {
    scope: 'ADMIN',
    level: 'INFO',
    channels: ['IN_APP'],
    digestible: false,
    description: 'A customer replied on a ticket — or reopened a resolved one.',
    title: (p) => `${p.reopened ? 'Reopened' : 'Reply'}: ${p.subject}`,
    body: (p) =>
      `${p.ticketNumber}${p.reopened ? ' was reopened by the customer' : ' has a new customer reply'}`,
    link: (p) => `/admin/tickets/${p.ticketId}`,
  },

  'support.sla_breached': {
    scope: 'ADMIN',
    level: 'CRITICAL',
    channels: ['IN_APP'],
    digestible: false,
    description: 'A ticket passed its first-response or resolution deadline. Once per ticket per clock.',
    title: (p) => `SLA breached: ${p.ticketNumber}`,
    body: (p) =>
      `${p.tenantName} · ${p.priority} · ${p.phase === 'first_response' ? 'no first response' : 'not resolved'} in time`,
    link: (p) => `/admin/tickets/${p.ticketId}`,
  },

  'support.ticket_updated': {
    scope: 'TENANT',
    level: 'INFO',
    channels: ['IN_APP', 'EMAIL'],
    digestible: false,
    description: 'Support replied on a ticket.',
    title: (p) => `Re: ${p.subject}`,
    body: (p) => `${p.authorName} replied`,
    link: (p) => `/app/support/${p.ticketId}`,
  },

  // ------------------------------------------------------------------ agent
  'agent.training_completed': {
    scope: 'TENANT',
    level: 'SUCCESS',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: true,
    description: 'A data source finished ingesting.',
    title: (p) => `${p.agentName} finished training`,
    body: (p) => `${p.sourceCount} ${p.sourceCount === 1 ? 'source' : 'sources'} indexed`,
    link: () => '/app/training',
  },

  'agent.training_failed': {
    scope: 'TENANT',
    level: 'CRITICAL',
    channels: ['IN_APP', 'EMAIL', 'WEBHOOK'],
    digestible: false,
    description: 'Ingestion failed and needs the customer to act.',
    title: (p) => `Training failed for ${p.agentName}`,
    body: (p) => p.reason ?? 'The document could not be processed.',
    link: () => '/app/knowledge',
  },

  // ---------------------------------------------------------------- reports
  'report.completed': {
    scope: 'TENANT',
    level: 'SUCCESS',
    channels: ['IN_APP', 'WEBHOOK'],
    digestible: true,
    description: 'A requested report finished and can be downloaded.',
    title: (p) => `Report ready: ${p.title}`,
    body: (p) => `${p.format} · ${p.rowCount} ${p.rowCount === 1 ? 'row' : 'rows'}`,
    link: () => '/app/reports',
  },

  'report.failed': {
    scope: 'TENANT',
    level: 'WARNING',
    channels: ['IN_APP'],
    digestible: false,
    description: 'A requested report could not be generated.',
    title: (p) => `Report failed: ${p.title}`,
    body: (p) => p.reason ?? 'The report could not be generated.',
    link: () => '/app/reports',
  },

  // ------------------------------------------------------------------ voice
  /**
   * Somebody on a call wanted a person (module 21.06).
   *
   * `CRITICAL` and emailed, because it is the one notification in this file
   * where a delay costs something irrecoverable: a caller is on the line now.
   * By the time a digest goes out they have hung up.
   */
  'voice.transfer_requested': {
    scope: 'TENANT',
    level: 'CRITICAL',
    channels: ['IN_APP', 'EMAIL', 'WEBHOOK'],
    digestible: false,
    description: 'A call needs a human.',
    title: () => 'A caller asked for a person',
    body: (p) => TRANSFER_REASONS[p.reason] ?? 'The agent could not help.',
    link: (p) => (p.conversationId ? `/app/conversations/${p.conversationId}` : '/app/playground'),
  },
};

/** Why a call was escalated, in words a person reading a notification wants. */
const TRANSFER_REASONS = {
  requested: 'They asked to speak to someone.',
  repeated_no_answer: 'The agent could not answer twice in a row.',
  long_conversation: 'A long call that was going in circles.',
};

export const CHANNELS = ['IN_APP', 'EMAIL', 'WEBHOOK'];

/**
 * Which events a tenant may subscribe a webhook to.
 *
 * ADMIN-scoped events are excluded, and the exclusion is here rather than at
 * the endpoint: a tenant subscribing to `lead.submitted` would receive every
 * other company's enquiries.
 */
export function webhookEventTypes() {
  return Object.entries(EVENTS)
    .filter(([, e]) => e.scope !== 'ADMIN' && e.channels.includes('WEBHOOK'))
    .map(([key]) => key)
    .sort();
}

export function eventKeys() {
  return Object.keys(EVENTS).sort();
}

/** @param {string} type */
export function isKnownEvent(type) {
  return Object.hasOwn(EVENTS, type);
}

// -----------------------------------------------------------------------------

function money(minor, currency = 'INR') {
  const amount = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format((Number(minor) || 0) / 100);
  return currency === 'INR' ? `₹${amount}` : `${currency} ${amount}`;
}

function formatDate(value) {
  return value
    ? new Date(value).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
    : '';
}
