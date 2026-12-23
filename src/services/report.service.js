import { company } from '../config/company.js';
import { isTest } from '../config/env.js';
import { ConflictError, InvalidStateError, NotFoundError, QuotaExceededError } from '../lib/errors.js';
import { chainStartForPlan } from '../lib/llm.js';
import { createLogger } from '../lib/logger.js';
import { withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { decideVisuals, FORMATS, renderReport } from '../lib/reports/report-document.js';
import { buildTable, inferColumns } from '../lib/reports/table.js';
import { DATASETS } from '../lib/reports/workspace-datasets.js';
import { runWithContext } from '../lib/request-context.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { queryDatabase } from './database-connector.service.js';
import { emitEvent } from './notification.service.js';
import { assertFeature, resolvePlanForTenant } from './plan.service.js';
import {
  planWorkspaceReport,
  ReportError,
  runWorkspacePlan,
  writeSummary,
} from './report-planner.service.js';
import { currentUsagePeriod } from './usage-period.service.js';
import { recordUsage } from './usage.service.js';
import { releaseOwner, trackObject } from './storage-inventory.service.js';
import { getLimit } from './entitlement.service.js';

const log = createLogger('reports');

/**
 * The Reports Generator (modules 28.01–28.07).
 *
 * ## The row is the job
 *
 * As with ingestion, the `reports` row is the source of truth and everything
 * else is a way of getting it processed sooner. A request writes the row as
 * `QUEUED` and starts work on it in the same process straight away; the
 * one-minute sweep picks up anything that was not started (a crash, a deploy)
 * or whose worker died holding it. Claiming is a conditional update, so the
 * request and the sweep cannot both run the same report.
 *
 * There is no Redis queue here, unlike ingestion. A report is seconds of work,
 * not minutes, and does not need to be spread across workers — and the sweep
 * already makes it survive the process that accepted it.
 *
 * ## What a plan limits (module 28.07)
 *
 * - **Formats** — each of PDF, Excel and PowerPoint is its own feature flag.
 * - **How many** — `monthlyReportQuota` per usage month (Phase 48.1), counted from usage
 *   records rather than from report rows, so deleting old reports does not
 *   hand the allowance back. Failed reports are not counted.
 * - **How often** — at most `MAX_IN_FLIGHT` generating at once per workspace.
 * - **How big** — `MAX_REPORT_ROWS` rows from workspace data, and the Phase 24
 *   500-row ceiling from a customer's database.
 * - **What from** — a connected database also needs the `custom_database` flag.
 */

export const MAX_IN_FLIGHT = 2;
export const RETENTION_DAYS = 90;
export const MAX_ATTEMPTS = 2;
/** A run that has held its claim this long is presumed dead. */
export const LEASE_MS = 10 * 60_000;
/** Phase 24's hard ceiling on rows from a customer's database. */
export const DATABASE_REPORT_ROWS = 500;
/** Planning, running and summarising together. A report is not worth waiting longer for. */
const RUN_BUDGET_MS = 120_000;

export const SOURCES = {
  workspace: 'Workspace activity',
  database: 'Connected database',
};

// =============================================================================
//  Requesting
// =============================================================================

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string|null} params.userId
 * @param {string} params.question
 * @param {'PDF'|'XLSX'|'PPTX'} params.format
 * @param {'workspace'|'database'} [params.source]
 */
export async function requestReport({ tenantId, userId, question, format, source = 'workspace' }) {
  await assertFeature(tenantId, FORMATS[format].feature);

  if (source === 'database') {
    await assertFeature(tenantId, 'custom_database');

    const connected = await prisma.integration.findFirst({
      where: { tenantId, type: 'DATABASE', status: 'CONNECTED', deletedAt: null },
      select: { id: true, config: true },
    });
    if (!connected) {
      throw new ConflictError('Connect a database on the Integrations page before reporting on it.');
    }
    if ((connected.config?.allowedTables ?? []).length === 0) {
      throw new ConflictError('Share at least one table on the Database card before reporting on it.');
    }
  }

  const quota = await reportQuota(tenantId);

  if (quota.inFlight >= MAX_IN_FLIGHT) {
    throw new ConflictError(
      `${MAX_IN_FLIGHT} reports are already being generated. Wait for one of them to finish.`,
      { reason: 'reports_in_flight', limit: MAX_IN_FLIGHT },
    );
  }

  /*
   * Reports still generating count against the allowance as well as finished
   * ones; otherwise ten requests sent at once would all pass a check that sees
   * none of them yet.
   */
  if (quota.limit !== null && quota.used + quota.inFlight >= quota.limit) {
    throw new QuotaExceededError('monthlyReportQuota', quota.limit, quota.used);
  }

  const report = await prisma.report.create({
    data: {
      tenantId,
      requestedById: userId ?? null,
      title: provisionalTitle(question),
      query: question,
      format,
      source,
      status: 'QUEUED',
      expiresAt: new Date(Date.now() + RETENTION_DAYS * 86_400_000),
    },
    include: REQUESTER,
  });

  log.info({ tenantId, reportId: report.id, format, source }, 'Report requested');
  dispatch(report.id);

  return serialise(report);
}

/** Generate the same report again, against today's data. */
export async function rerunReport(tenantId, reportId, userId) {
  const original = await prisma.report.findFirst({ where: { id: reportId, tenantId } });
  if (!original) throw new NotFoundError('Report');

  return requestReport({
    tenantId,
    userId,
    question: original.query,
    format: original.format,
    source: original.source,
  });
}

/**
 * Start a report now, in this process, without making the request wait.
 *
 * Not in tests: there the test drives `runReport` itself, so that what it
 * asserts on is not racing a background task.
 */
function dispatch(reportId) {
  if (isTest) return;

  setImmediate(() => {
    runReport(reportId).catch((error) => log.error({ err: error, reportId }, 'A report run threw'));
  });
}

// =============================================================================
//  Running
// =============================================================================

/**
 * Claim and generate one report.
 *
 * @param {string} reportId
 * @returns {Promise<{ claimed: boolean, status?: string }>}
 */
export async function runReport(reportId) {
  const staleBefore = new Date(Date.now() - LEASE_MS);

  const claimed = await runAsSystem('claim a report', () =>
    prisma.report.updateMany({
      where: {
        id: reportId,
        OR: [{ status: 'QUEUED' }, { status: 'RUNNING', startedAt: { lt: staleBefore } }],
      },
      data: { status: 'RUNNING', startedAt: new Date(), attempts: { increment: 1 } },
    }),
  );

  if (claimed.count === 0) return { claimed: false };

  const report = await runAsSystem('load a claimed report', () =>
    prisma.report.findUnique({ where: { id: reportId } }),
  );

  // Everything from here runs as the report's tenant, so every model query is
  // scoped exactly as it would be inside that customer's own request.
  return runWithContext(
    { tenantId: report.tenantId, actorType: 'SYSTEM', requestId: `report:${report.id}` },
    async () => {
      const started = Date.now();

      try {
        const generated = await withMetering(
          {
            tenantId: report.tenantId,
            agentId: report.agentId ?? undefined,
            feature: 'REPORTS',
            ...(report.requestedById ? { actorType: 'MEMBER', actorId: report.requestedById } : { actorType: 'SYSTEM' }),
            resourceType: 'report',
            resourceId: report.id,
          },
          () => generate(report),
        );

        const key = `reports/${report.tenantId}/${report.id}.${FORMATS[report.format].extension}`;
        const stored = await storage().put(key, generated.buffer, {
          contentType: FORMATS[report.format].contentType,
        });
        // Phase 48.2: the generated file, in the storage inventory.
        await trackObject({
          tenantId: report.tenantId,
          agentId: report.agentId ?? undefined,
          category: 'REPORT',
          contentClass: report.format === 'PDF' ? 'PDF' : report.format === 'XLSX' ? 'SPREADSHEET' : 'PRESENTATION',
          bytes: generated.buffer.length,
          ownerType: 'report',
          ownerId: report.id,
          name: generated.title,
          storageKey: key,
          ...(report.requestedById ? { createdByType: 'MEMBER', createdById: report.requestedById } : {}),
        });

        await prisma.report.update({
          where: { id: report.id },
          data: {
            status: 'COMPLETED',
            title: generated.title,
            fileKey: key,
            fileUrl: `/v1/reports/${report.id}/download`,
            sizeBytes: stored.sizeBytes,
            rowCount: generated.rowCount,
            summary: generated.summary,
            queryPlan: generated.queryPlan,
            generationMs: Date.now() - started,
            completedAt: new Date(),
            errorMessage: null,
          },
        });

        await recordUsage({
          tenantId: report.tenantId,
          metric: 'REPORTS_GENERATED',
          quantity: 1,
          unit: 'report',
          agentId: report.agentId ?? undefined,
          feature: 'REPORTS',
          ...(report.requestedById ? { actorType: 'MEMBER', actorId: report.requestedById } : { actorType: 'SYSTEM' }),
          resourceType: 'report',
          resourceId: report.id,
          idempotencyKey: `report:${report.id}`,
          meta: { reportId: report.id, format: report.format, source: report.source },
        });

        await emitEvent(
          'report.completed',
          {
            reportId: report.id,
            title: generated.title,
            format: FORMATS[report.format].label,
            rowCount: generated.rowCount,
          },
          { tenantId: report.tenantId },
        ).catch((error) => log.warn({ err: error }, 'Could not announce a finished report'));

        log.info(
          {
            reportId: report.id,
            tenantId: report.tenantId,
            rows: generated.rowCount,
            ms: Date.now() - started,
          },
          'Report generated',
        );
        return { claimed: true, status: 'COMPLETED' };
      } catch (error) {
        return fail(report, error);
      }
    },
  );
}

async function generate(report) {
  const signal = AbortSignal.timeout(RUN_BUDGET_MS);

  const [plan, tenant] = await Promise.all([
    resolvePlanForTenant(report.tenantId),
    runAsSystem('name a workspace for a report', () =>
      prisma.tenant.findUnique({ where: { id: report.tenantId }, select: { name: true } }),
    ),
  ]);
  const startAt = chainStartForPlan(plan?.features ?? {});

  let table;
  let title;
  let chartPreference;
  let appendix;
  let sourceLine;
  let queryPlan;

  if (report.source === 'database') {
    const outcome = await queryDatabase({
      tenantId: report.tenantId,
      question: report.query,
      maxRows: DATABASE_REPORT_ROWS,
      signal,
    });

    if (!outcome.ok) throw databaseFailure(outcome);

    const { result } = outcome;
    table = buildTable(inferColumns(result.columns, result.rows), result.rows, {
      truncated: result.truncated,
    });
    title = report.title;
    appendix = { kind: 'sql', text: result.sql };
    sourceLine = `Your connected database, read-only. Tables read: ${result.tables.join(', ') || '—'}.`;
    queryPlan = { kind: 'sql', sql: result.sql, tables: result.tables };
  } else {
    const planned = await planWorkspaceReport({ question: report.query, startAt, signal });

    try {
      table = await runWorkspacePlan(planned.plan, report.tenantId);
    } catch (error) {
      throw new ReportError('The report query failed to run. It will be retried.', {
        retryable: true,
        code: 'query_failed',
        cause: error,
      });
    }

    title = planned.plan.title;
    chartPreference = planned.plan.chart;
    appendix = { kind: 'plan', text: JSON.stringify(planned.plan, null, 2) };
    sourceLine = `${SOURCES.workspace}: ${DATASETS[planned.plan.dataset].label.toLowerCase()}, in UTC.`;
    queryPlan = { kind: 'plan', plan: planned.plan };
  }

  const { chart, figures } = decideVisuals({ table, chartPreference });
  const summary = await writeSummary({ question: report.query, table, figures, startAt, signal });

  const generatedAt = new Date();
  const document = {
    title,
    question: report.query,
    generatedAt,
    workspaceName: tenant?.name ?? 'Workspace',
    productName: company.legalName || 'AI Agent Platform',
    metaLine: [
      `Generated ${formatDay(generatedAt)}`,
      SOURCES[report.source],
      `${table.rowCount} row${table.rowCount === 1 ? '' : 's'}${table.truncated ? ' (limit reached)' : ''}`,
    ].join('  ·  '),
    sourceLine,
    summary: summary.summary,
    figures,
    table,
    chart,
    chartTitle: chart ? title : undefined,
    appendix,
  };

  const buffer = await renderReport(report.format, document);

  return {
    buffer,
    title,
    rowCount: table.rowCount,
    summary: summary.summary,
    queryPlan: { ...queryPlan, summarySource: summary.source, truncated: table.truncated },
  };
}

/** What each Phase 24 refusal means to the person who asked. */
function databaseFailure(outcome) {
  switch (outcome.reason) {
    case 'not_connected':
    case 'no_shared_tables':
      return new ReportError('No database is connected with shared tables to report on.', {
        code: outcome.reason,
      });
    case 'not_a_data_question':
      return new ReportError('This question could not be answered from the tables you have shared.', {
        code: outcome.reason,
      });
    case 'refused':
      return new ReportError(
        'The query written for this question was refused by the read-only guard, so nothing was run. ' +
          'Try asking about the shared tables more directly. The refusal is on the Database card’s query log.',
        { code: outcome.reason },
      );
    case 'generation_failed':
      return new ReportError('The AI model was unavailable while writing the query. It will be retried.', {
        retryable: true,
        code: outcome.reason,
      });
    default:
      return new ReportError(
        `Your database could not run the query: ${String(outcome.detail ?? '').slice(0, 200)}`,
        {
          retryable: true,
          code: outcome.reason,
        },
      );
  }
}

async function fail(report, error) {
  const known = error instanceof ReportError;
  const retryable = known ? error.retryable : true;
  const message = known ? error.message : 'Something went wrong while generating this report.';
  // `attempts` was incremented by the claim, so it already counts this run.
  const again = retryable && report.attempts < MAX_ATTEMPTS;

  if (!known) log.error({ err: error, reportId: report.id }, 'A report failed unexpectedly');
  else log.warn({ reportId: report.id, code: error.code, again }, 'A report failed');

  await runAsSystem('record a failed report', () =>
    prisma.report.update({
      where: { id: report.id },
      data: { status: again ? 'QUEUED' : 'FAILED', errorMessage: message },
    }),
  );

  if (!again) {
    await emitEvent(
      'report.failed',
      { reportId: report.id, title: report.title, reason: message },
      { tenantId: report.tenantId },
    ).catch((e) => log.warn({ err: e }, 'Could not announce a failed report'));
  }

  return { claimed: true, status: again ? 'QUEUED' : 'FAILED' };
}

/**
 * Pick up whatever is waiting, then clear out expired files.
 *
 * @param {{ limit?: number }} [options]
 */
export async function runReportSweep({ limit = 10 } = {}) {
  const staleBefore = new Date(Date.now() - LEASE_MS);

  const due = await runAsSystem('find waiting reports', () =>
    prisma.report.findMany({
      where: { OR: [{ status: 'QUEUED' }, { status: 'RUNNING', startedAt: { lt: staleBefore } }] },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    }),
  );

  const results = { examined: due.length, completed: 0, failed: 0, requeued: 0, skipped: 0 };

  for (const { id } of due) {
    const outcome = await runReport(id).catch((error) => {
      log.error({ err: error, reportId: id }, 'A report run threw outside its own handling');
      return { claimed: true, status: 'FAILED' };
    });

    if (!outcome.claimed) results.skipped += 1;
    else if (outcome.status === 'COMPLETED') results.completed += 1;
    else if (outcome.status === 'QUEUED') results.requeued += 1;
    else results.failed += 1;
  }

  return results;
}

/**
 * Delete files past their retention date. The row stays, so the history still
 * shows the question and can run it again.
 */
export async function expireReports({ limit = 200 } = {}) {
  const expired = await runAsSystem('find expired reports', () =>
    prisma.report.findMany({
      where: { expiresAt: { lt: new Date() }, fileKey: { not: null } },
      take: limit,
      select: { id: true, fileKey: true },
    }),
  );

  for (const report of expired) {
    await storage()
      .remove(report.fileKey)
      .catch((error) =>
        log.warn({ err: error, reportId: report.id }, 'Could not remove an expired report file'),
      );

    await runAsSystem('mark a report expired', () =>
      prisma.report.update({ where: { id: report.id }, data: { fileKey: null } }),
    );
    await releaseOwner('report', report.id);
  }

  return { expired: expired.length };
}

// =============================================================================
//  Reading (module 28.06)
// =============================================================================

const REQUESTER = { requester: { select: { firstName: true, lastName: true, email: true } } };

export async function listReports(tenantId, { limit = 50, status } = {}) {
  const [reports, quota] = await Promise.all([
    prisma.report.findMany({
      where: { tenantId, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: REQUESTER,
    }),
    reportQuota(tenantId),
  ]);

  return { reports: reports.map(serialise), quota };
}

export async function getReport(tenantId, reportId) {
  const report = await prisma.report.findFirst({ where: { id: reportId, tenantId }, include: REQUESTER });
  if (!report) throw new NotFoundError('Report');
  return { ...serialise(report), queryPlan: report.queryPlan };
}

/** @returns {Promise<{ buffer: Buffer, filename: string, contentType: string }>} */
export async function downloadReport(tenantId, reportId) {
  const report = await prisma.report.findFirst({ where: { id: reportId, tenantId } });
  if (!report) throw new NotFoundError('Report');

  if (report.status !== 'COMPLETED') {
    throw new InvalidStateError('This report has not finished generating.', { status: report.status });
  }
  if (!report.fileKey) {
    throw new InvalidStateError(
      `This report's file was removed after ${RETENTION_DAYS} days. Run it again for a fresh copy.`,
      { reason: 'expired' },
    );
  }

  const format = FORMATS[report.format];
  return {
    buffer: await storage().get(report.fileKey),
    filename: `${slug(report.title)}-${report.createdAt.toISOString().slice(0, 10)}.${format.extension}`,
    contentType: format.contentType,
  };
}

export async function deleteReport(tenantId, reportId) {
  const report = await prisma.report.findFirst({ where: { id: reportId, tenantId } });
  if (!report) throw new NotFoundError('Report');
  if (report.status === 'RUNNING') throw new ConflictError('This report is still generating.');

  if (report.fileKey) {
    await storage()
      .remove(report.fileKey)
      .catch((error) => log.warn({ err: error, reportId }, 'Could not remove a report file'));
  }

  await prisma.report.delete({ where: { id: report.id } });
  await releaseOwner('report', report.id);
}

/**
 * The allowance, what is used and what is still running.
 *
 * `limit: null` is unlimited — the schema stores that as `0`, which is a
 * dangerous number to hand a client to divide by.
 */
export async function reportQuota(tenantId) {
  const period = await currentUsagePeriod(tenantId);

  const [limit, used, inFlight, plan] = await Promise.all([
    getLimit(tenantId, 'reports_per_period'),
    runAsSystem('count reports this usage month', () =>
      prisma.usageRecord.aggregate({
        where: { tenantId, metric: 'REPORTS_GENERATED', occurredAt: { gte: period.start, lt: period.end } },
        _sum: { quantity: true },
      }),
    ),
    prisma.report.count({ where: { tenantId, status: { in: ['QUEUED', 'RUNNING'] } } }),
    resolvePlanForTenant(tenantId),
  ]);

  const features = plan?.features ?? {};

  return {
    limit: limit.unlimited ? null : limit.value,
    used: used._sum.quantity ?? 0,
    inFlight,
    maxInFlight: MAX_IN_FLIGHT,
    formats: Object.fromEntries(
      Object.entries(FORMATS).map(([key, f]) => [key, features[f.feature] === true]),
    ),
    databaseAvailable: features.custom_database === true,
    retentionDays: RETENTION_DAYS,
  };
}

function serialise(report) {
  const requester = report.requester;
  return {
    id: report.id,
    title: report.title,
    question: report.query,
    format: report.format,
    source: report.source,
    status: report.status,
    rowCount: report.rowCount,
    sizeBytes: report.sizeBytes,
    summary: report.summary,
    errorMessage: report.errorMessage,
    generationMs: report.generationMs,
    available: report.status === 'COMPLETED' && Boolean(report.fileKey),
    expired: report.status === 'COMPLETED' && !report.fileKey,
    requestedBy: requester
      ? [requester.firstName, requester.lastName].filter(Boolean).join(' ') || requester.email
      : null,
    createdAt: report.createdAt,
    completedAt: report.completedAt,
    expiresAt: report.expiresAt,
  };
}

// =============================================================================

/** The title shown while the plan — which names the report properly — is still being made. */
function provisionalTitle(question) {
  const clean = question
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[?.!]+$/, '');
  const capped = clean.length > 80 ? `${clean.slice(0, 77)}…` : clean;
  return capped ? capped[0].toUpperCase() + capped.slice(1) : 'Report';
}

function slug(text) {
  return (
    String(text)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 60) || 'report'
  );
}

function formatDay(date) {
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
