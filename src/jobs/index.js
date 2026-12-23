import { registerJob } from '../lib/scheduler.js';
import { runDunningSweep, runReconciliation, runRecurringBilling } from '../services/billing.service.js';
import {
  expireStaleContracts,
  runRenewalReminders as runContractRenewalReminders,
} from '../services/contract.service.js';
import { runCrawlRefresh } from '../services/crawl.service.js';
import { dispatchCalls } from '../services/calling-line.service.js';
import { runDueSyncs } from '../services/data-sync.service.js';
import { runDueDatabaseSyncs } from '../services/knowledge-database.service.js';
import { pollAllMailboxes } from '../services/email-channel.service.js';
import { runIngestionSweep } from '../services/ingestion.service.js';
// Registers the PARSING and CHUNKING stages as an import side effect, so a
// sweep on an instance that never started a worker still has the whole
// pipeline rather than quietly stopping every document at SCANNING.
import '../services/parsing.service.js';
import '../services/embedding.service.js';
import { markOverdueInvoices } from '../services/invoice.service.js';
import { runEmailRetries } from '../services/email.service.js';
import { runNotificationDigest } from '../services/notification-digest.service.js';
import { disableFailingEndpoints, runWebhookDeliveries } from '../services/webhook.service.js';
import { runOverageBilling } from '../services/overage.service.js';
import {
  runCancellationSweep,
  runRenewalReminders,
  runTrialExpiry,
  runWinBackCampaign,
} from '../services/subscription.service.js';
import { runRetentionSweep } from '../services/tenant-provisioning.service.js';
import { expireReports, runReportSweep } from '../services/report.service.js';
import { runSupportSweep } from '../services/support.service.js';
import { runDueDelays } from '../services/bot-runtime.service.js';
import { getPlatformUsage } from '../services/usage-monitor.service.js';
import { findStorageOrphans, reconcileStorage, writeStorageSnapshot } from '../services/storage-reconcile.service.js';
import { evaluateAlarms } from '../services/alarm.service.js';
import { expireOverrides } from '../services/quota-request.service.js';
import { applyRetention } from '../services/usage-retention.service.js';
import { purgeApiRequestLogs } from '../services/api-metering.service.js';
import { expireOpenCheckouts } from '../services/checkout.service.js';
import { purgePendingSignups } from '../services/signup.service.js';
import { runHourlyRollup } from '../services/usage-hourly.service.js';
import { runMarginChecks, runQuotaChecks, runUsageRollup } from '../services/usage-rollup.service.js';

/**
 * Everything that runs on a clock.
 *
 * One file, deliberately. Scattering `registerJob` calls through the services
 * makes "what runs at 3am and in what order" a question you answer by grepping,
 * and the order genuinely matters here.
 *
 * ## The order of the nightly billing chain
 *
 * ```
 * 01:00  overage      bills the period that just closed …
 * 02:00  recurring    … before that period rolls forward and the next invoice is raised
 * 03:00  trial-expiry converts trials whose first period starts now
 * 03:30  cancellations ends the ones that asked to stop
 * 04:00  dunning      escalates what is still unpaid
 * 05:00  reconcile    asks the gateway what it actually took
 * ```
 *
 * Overage must run before recurring billing, because recurring billing moves
 * `currentPeriodStart` forward and the closed period would no longer be
 * addressable. Reconciliation runs last so it sees the night's work.
 *
 * Everything here is idempotent. A job that runs twice, or that is triggered by
 * hand after a failure, must produce the same result as running once — which is
 * what makes the manual re-run button on the admin screen safe.
 */
export function registerAllJobs() {
  // --- billing chain ---------------------------------------------------------

  registerJob({
    name: 'billing:overage',
    schedule: '0 1 * * *',
    description: 'Invoice usage above plan quota for periods that have closed',
    supportsDryRun: true,
    handler: (options) => runOverageBilling({ ...options }),
  });

  registerJob({
    name: 'billing:recurring',
    schedule: '0 2 * * *',
    description: 'Raise the next period’s invoice and roll the billing period forward',
    // The longest-running job here: one invoice per due subscription, each
    // with its own gateway order. Given room so the lock is never the reason
    // a run is cut short.
    lockTtlMs: 30 * 60_000,
    supportsDryRun: true,
    handler: (options) => runRecurringBilling({ ...options }),
  });

  registerJob({
    name: 'subscriptions:trial-expiry',
    // Hourly, not daily: a trial that ends at 09:00 should not get fifteen more
    // free hours because the daily run is at midnight.
    schedule: '5 * * * *',
    description: 'Convert trials that have ended into paying subscriptions',
    supportsDryRun: true,
    handler: (options) => runTrialExpiry({ ...options }),
  });

  registerJob({
    name: 'subscriptions:cancellations',
    schedule: '30 3 * * *',
    description: 'End subscriptions whose cancellation date has arrived',
    supportsDryRun: true,
    handler: (options) => runCancellationSweep({ ...options }),
  });

  registerJob({
    name: 'billing:dunning',
    schedule: '0 4 * * *',
    description: 'Suspend workspaces whose grace period has run out',
    supportsDryRun: true,
    handler: (options) => runDunningSweep({ ...options }),
  });

  registerJob({
    name: 'billing:reconciliation',
    schedule: '0 5 * * *',
    description: 'Ask the gateway what it actually collected, and fix what we missed',
    supportsDryRun: true,
    handler: (options) => runReconciliation({ ...options }),
  });

  registerJob({
    name: 'billing:mark-overdue',
    // Hourly. An invoice that passed its due date at 09:00 should read OVERDUE
    // when somebody looks at 10:00, not the next morning.
    schedule: '15 * * * *',
    description: 'Move invoices past their due date to OVERDUE',
    handler: () => markOverdueInvoices({}),
  });

  // --- customer communication ------------------------------------------------

  registerJob({
    name: 'subscriptions:renewal-reminders',
    // 10:00 local, not 03:00. These are read by people.
    schedule: '0 10 * * *',
    description: 'Warn about upcoming renewals and trials about to end',
    handler: () => runRenewalReminders({}),
  });

  registerJob({
    name: 'subscriptions:win-back',
    // Weekly. A daily win-back job is a daily opportunity to email somebody
    // who has already left.
    schedule: '0 11 * * 2',
    description: 'One email to customers who left a few weeks ago',
    supportsDryRun: true,
    handler: (options) => runWinBackCampaign({ ...options }),
  });

  registerJob({
    name: 'contracts:renewal-reminders',
    schedule: '0 9 * * *',
    description: 'Remind admins about contracts approaching their renewal date',
    handler: () => runContractRenewalReminders({}),
  });

  registerJob({
    name: 'contracts:expiry',
    schedule: '0 6 * * *',
    description: 'Expire contracts that were never signed',
    handler: () => expireStaleContracts({}),
  });

  registerJob({
    name: 'emails:retry',
    /*
     * Every ten minutes, not hourly.
     *
     * The backoff schedule starts at one minute, so an hourly sweep would turn
     * "retry in a minute" into "retry in up to an hour" and make the first two
     * steps of the schedule meaningless. Ten minutes keeps the early retries
     * roughly honest without polling an empty table constantly.
     */
    schedule: '*/10 * * * *',
    description: 'Re-send emails that failed for a transient reason',
    supportsDryRun: true,
    handler: (options) => runEmailRetries({ ...options }),
  });

  // --- notifications (Phase 11) ----------------------------------------------

  registerJob({
    name: 'webhooks:deliver',
    /*
     * Every minute. A webhook is the mechanism a customer builds automation on
     * — an order that arrives five minutes late is a support ticket, and the
     * retry schedule's first step is one minute, so anything slower makes that
     * step meaningless.
     *
     * The lock keeps this to one instance, so a minute-by-minute schedule does
     * not multiply outbound requests by the instance count.
     */
    schedule: '* * * * *',
    description: 'POST queued webhook deliveries to tenant endpoints',
    lockTtlMs: 5 * 60_000,
    supportsDryRun: true,
    handler: (options) => runWebhookDeliveries({ ...options }),
  });

  registerJob({
    name: 'notifications:digest',
    // 08:00 local. A digest is read over coffee, not at 3am — and batching
    // exists precisely so these do not interrupt.
    schedule: '0 8 * * *',
    description: 'Email a batch of low-priority notifications nobody has read yet',
    supportsDryRun: true,
    handler: (options) => runNotificationDigest({ ...options }),
  });

  registerJob({
    name: 'webhooks:disable-failing',
    schedule: '0 4 * * *',
    description: 'Disable endpoints that have failed continuously',
    supportsDryRun: true,
    handler: (options) => disableFailingEndpoints({ ...options }),
  });

  // --- ingestion -------------------------------------------------------------

  registerJob({
    name: 'ingestion:sweep',
    /*
     * Every minute, and the only job here that runs that often.
     *
     * Without Redis this *is* the queue, and a customer watching an upload sit
     * in "Queued" for five minutes assumes it is broken. With Redis it is the
     * safety net that recovers jobs whose dispatch failed, whose worker died
     * holding a lease, or whose retry backoff has expired.
     *
     * A short lock: the run is bounded to 20 jobs, and a stuck lock that
     * outlives the run would stall the queue for everybody on the instance.
     */
    schedule: '* * * * *',
    description: 'Run ingestion jobs that nobody picked up',
    lockTtlMs: 2 * 60_000,
    handler: () => runIngestionSweep({}),
  });

  registerJob({
    name: 'email:poll',
    /*
     * Every two minutes.
     *
     * A support email answered within two minutes reads as attentive; within
     * twenty it reads as a queue. The cost is one IMAP handshake per connected
     * mailbox per run, which is why `pollAllMailboxes` is deliberately
     * sequential — a burst of simultaneous connections from one IP is what gets
     * a mail provider to start rate-limiting an address that was working.
     *
     * The lock TTL is generous because a mailbox with a backlog does real work:
     * twenty-five messages, each a retrieval and a model call.
     */
    schedule: '*/2 * * * *',
    description: 'Read connected mailboxes and answer what is in them',
    lockTtlMs: 10 * 60_000,
    handler: () => pollAllMailboxes({}),
  });

  registerJob({
    name: 'crawl:refresh',
    /*
     * Hourly, not daily. The cadence a customer picks is daily or weekly, and
     * checking once a day means a "daily" refresh drifts by up to 24 hours
     * depending on when they set it up. Hourly makes "daily" mean daily.
     *
     * Nothing is fetched here — due sources are queued, and the ingestion
     * worker does the crawling with its own concurrency and politeness limits.
     */
    schedule: '20 * * * *',
    description: 'Queue websites whose scheduled re-crawl is due',
    handler: () => runCrawlRefresh({}),
  });

  registerJob({
    name: 'calling:dial',
    // Every minute: a retry or a scheduled call goes out on the minute it is due.
    schedule: '* * * * *',
    description: 'Dial the calling agents’ calls that are due, within hours and limits',
    lockTtlMs: 55_000,
    handler: () => dispatchCalls({}),
  });

  registerJob({
    name: 'data-sync:run',
    /*
     * 2026-12-11: URL and database syncs that are due. Every ten minutes, so
     * "hourly" means hourly; at most ten per sweep, each locked while it runs.
     */
    schedule: '*/10 * * * *',
    description: 'Run the data syncs (URL feeds, database queries) that are due',
    lockTtlMs: 9 * 60_000,
    handler: () => runDueSyncs({}),
  });

  registerJob({
    name: 'knowledge-databases:sync',
    // 2026-12-22: connected databases whose hourly / 6-hourly / daily sync is due.
    schedule: '*/10 * * * *',
    description: 'Re-read the connected databases whose sync is due, so agents keep learning their tables',
    lockTtlMs: 9 * 60_000,
    handler: () => runDueDatabaseSyncs({}),
  });

  // --- support (Phase 31) ----------------------------------------------------

  registerJob({
    name: 'support:sla',
    /*
     * Every five minutes. The shortest promise is a one-hour first response on
     * an URGENT priority-support ticket; an hourly check would announce that
     * breach up to an hour late.
     */
    schedule: '*/5 * * * *',
    description: 'Announce SLA breaches and close resolved tickets nobody reopened',
    handler: () => runSupportSweep({}),
  });

  // --- usage & cost (Phase 29) -----------------------------------------------

  registerJob({
    name: 'usage:rollup',
    /*
     * Hourly, recomputing today and yesterday. The 00:05 run is the one that
     * finalises yesterday — before `billing:overage` at 01:00 reads the
     * rollups for a period that closed at midnight.
     *
     * Quota warnings run straight after, so a tenant crossing 80% hears about
     * it within the hour rather than the next morning.
     */
    schedule: '5 * * * *',
    description: 'Roll usage up into daily totals and costs, then check quotas',
    lockTtlMs: 15 * 60_000,
    handler: async () => {
      const rollup = await runUsageRollup({});
      const quotas = await runQuotaChecks({});
      return { rollup, quotas };
    },
  });

  registerJob({
    name: 'usage:hourly',
    /*
     * Phase 48.1: the hourly totals every usage dashboard reads. Every 15
     * minutes, so a chart is never more than about 20 minutes behind; each run
     * only sums the hours new rows landed in.
     */
    schedule: '*/15 * * * *',
    description: 'Sum usage by hour, agent, metric and feature for the dashboards',
    lockTtlMs: 10 * 60_000,
    handler: () => runHourlyRollup({}),
  });

  registerJob({
    name: 'storage:reconcile',
    /*
     * Phase 48.3, nightly at 02:00 UTC: re-measure every workspace's storage
     * from the tables that own it, release what is gone, report drift, then
     * write the day's snapshot for the growth chart. On Sundays it also walks
     * the stored files for ones no record accounts for.
     */
    schedule: '0 2 * * *',
    description: 'Re-measure storage, snapshot it, and (Sundays) list files no record accounts for',
    lockTtlMs: 60 * 60_000,
    handler: async () => {
      const reconcile = await reconcileStorage({});
      const snapshot = await writeStorageSnapshot({});
      const orphans = new Date().getUTCDay() === 0 ? await findStorageOrphans({}) : null;
      return { reconcile, snapshot, orphans };
    },
  });

  registerJob({
    name: 'checkout:expire',
    // Phase 48.8: unpaid checkouts close after 30 minutes and their invoices are voided.
    schedule: '*/5 * * * *',
    description: 'Expire checkouts that were not paid and void their invoices',
    handler: () => expireOpenCheckouts({}),
  });

  registerJob({
    name: 'overrides:expire',
    // Phase 48.16: staff overrides past their end date give way to the plan's limit.
    schedule: '10 0 * * *',
    description: 'Remove workspace limit overrides past their end date',
    handler: () => expireOverrides({}),
  });

  registerJob({
    name: 'alarms:evaluate',
    // Phase 48.14: every five minutes; notifies once per change into ALARM.
    schedule: '*/5 * * * *',
    description: 'Evaluate workspace alarms and budgets',
    lockTtlMs: 4 * 60_000,
    handler: () => evaluateAlarms({}),
  });

  registerJob({
    name: 'api-logs:purge',
    // Phase 48.13: request logs are kept 7 days; counts live on in usage records.
    schedule: '40 3 * * *',
    description: 'Remove API request logs older than 7 days',
    handler: () => purgeApiRequestLogs({}),
  });

  registerJob({
    name: 'usage:retention',
    // Phase 48.18: raw usage and hourly totals 13 months, snapshots 2 years, alarm history 1 year.
    schedule: '50 3 * * *',
    description: 'Remove usage data past its retention period, in batches',
    lockTtlMs: 30 * 60_000,
    handler: () => applyRetention({}),
  });

  registerJob({
    name: 'signup:purge',
    // Phase 48.7: sign-ups never verified are kept a day, then removed.
    schedule: '20 3 * * *',
    description: 'Remove website sign-ups whose email code was never entered',
    handler: () => purgePendingSignups({}),
  });

  registerJob({
    name: 'usage:margin',
    schedule: '30 9 * * *',
    description: 'Alert the Admin team about tenants whose projected margin is below the threshold',
    handler: () => runMarginChecks({ monitor: getPlatformUsage }),
  });

  // --- reports (Phase 28) ----------------------------------------------------

  registerJob({
    name: 'reports:sweep',
    /*
     * Every minute. A report normally starts the moment it is requested, in the
     * process that accepted it; this is what finishes the ones that process did
     * not — a deploy mid-run, a crash, or a retry after the model was briefly
     * unavailable.
     */
    schedule: '* * * * *',
    description: 'Generate reports that are waiting, and recover ones whose run died',
    lockTtlMs: 5 * 60_000,
    handler: () => runReportSweep({}),
  });

  registerJob({
    name: 'reports:expire',
    schedule: '30 6 * * *',
    description: 'Delete generated report files past their retention period',
    handler: () => expireReports({}),
  });

  // --- bots (Phase 38) --------------------------------------------------------

  registerJob({
    name: 'bots:wake',
    /*
     * Every minute. Short Delay steps are also timed in the process that set
     * them; this is what wakes the long ones, the ones a deploy interrupted,
     * and ends sessions whose question was never answered.
     */
    schedule: '* * * * *',
    description: 'Resume bot sessions whose Delay step is due, and expire unanswered ones',
    handler: () => runDueDelays({}),
  });

  // --- housekeeping ----------------------------------------------------------

  registerJob({
    name: 'tenants:retention-sweep',
    schedule: '0 7 * * *',
    description: 'Delete data for churned tenants whose retention window has passed',
    // Irreversible. Given a long lock so a slow run cannot be started twice.
    lockTtlMs: 30 * 60_000,
    supportsDryRun: true,
    handler: (options) => runRetentionSweep({ ...options }),
  });
}
