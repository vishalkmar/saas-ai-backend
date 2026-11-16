import { complete, stripThinking } from '../lib/llm.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { buildTable, checkSummary, plainSummary, tableAsText } from '../lib/reports/table.js';
import { compilePlan, describeCatalog, PlanError, validatePlan } from '../lib/reports/workspace-datasets.js';

const log = createLogger('report-planner');

/**
 * From a question to a result table, and from a table to a summary
 * (module 28.01).
 *
 * ## How this reuses Phase 18
 *
 * The answer graph in `agent-graph.service.js` is a sequence of small model
 * calls, each allowed to decline, each checked before the next runs. A report
 * is the same shape with different steps:
 *
 * ```
 * plan ──▶ validate ──▶ (one repair) ──▶ run ──▶ summarise ──▶ check summary
 * ```
 *
 * and it uses the same pieces: the same failover model chain (and the same
 * plan-based starting point in it), the same `NO_…` escape hatch instead of
 * forcing an answer, and — for a customer's own database — the Phase 24 branch
 * of the graph itself, unchanged apart from a larger row limit.
 *
 * ## A failure here is a sentence for the customer
 *
 * `ReportError` carries a message that is shown on the report row as-is. It is
 * written for the person who asked, not for a log.
 */

export class ReportError extends Error {
  /**
   * @param {string} message      shown to the customer
   * @param {object} [options]
   * @param {boolean} [options.retryable]  worth another attempt (a model or a database was unavailable)
   * @param {string} [options.code]
   */
  constructor(message, { retryable = false, code = 'report_failed', cause } = {}) {
    super(message, { cause });
    this.name = 'ReportError';
    this.retryable = retryable;
    this.code = code;
  }
}

/**
 * The first plan and up to two repairs with the validator's complaints. Plans
 * are small and quick; a third go recovers most questions a smaller model gets
 * wrong twice, which is cheaper than failing the report.
 */
const PLAN_ATTEMPTS = 3;

/**
 * @param {object} params
 * @param {string} params.question
 * @param {Date} [params.today]
 * @param {number} [params.startAt]  where in the model chain to begin (see `chainStartForPlan`)
 * @param {AbortSignal} [params.signal]
 */
export async function planWorkspaceReport({ question, today = new Date(), startAt = 0, signal }) {
  const messages = [
    { role: 'system', content: plannerPrompt(today) },
    { role: 'user', content: question },
  ];

  let lastProblems = [];

  for (let attempt = 1; attempt <= PLAN_ATTEMPTS; attempt += 1) {
    let completion;
    try {
      completion = await complete({ messages, temperature: 0, maxTokens: 600, startAt, signal });
    } catch (error) {
      throw new ReportError(
        'The report could not be planned because the AI model is unavailable. It will be retried.',
        {
          retryable: true,
          code: 'model_unavailable',
          cause: error,
        },
      );
    }

    const text = stripThinking(completion.text ?? '').trim();

    if (/^NO_REPORT\b/i.test(text)) {
      const reason = text.replace(/^NO_REPORT[:\s-]*/i, '').trim();
      throw new ReportError(
        reason
          ? `This question cannot be answered from your workspace data: ${reason.slice(0, 300)}`
          : 'This question cannot be answered from your workspace data.',
        { code: 'not_answerable' },
      );
    }

    try {
      const plan = validatePlan(parseJson(text));
      return { plan, model: completion.model, attempts: attempt };
    } catch (error) {
      if (!(error instanceof PlanError) && !(error instanceof SyntaxError)) throw error;

      lastProblems = error instanceof PlanError ? error.problems : ['The reply was not valid JSON.'];
      log.info({ attempt, problems: lastProblems }, 'A report plan was rejected');

      /*
       * The repair turn. The model sees exactly what was wrong, phrased as
       * instructions, and gets one more go. A second failure is a question the
       * catalog genuinely cannot express, and saying so beats a third guess.
       */
      messages.push({ role: 'assistant', content: text });
      messages.push({
        role: 'user',
        content: `That plan is not valid:\n- ${lastProblems.join('\n- ')}\nReply with a corrected JSON plan only, or NO_REPORT.`,
      });
    }
  }

  throw new ReportError(
    'This question could not be turned into a report over your workspace data. Try naming what to count and how to group it — for example “conversations per channel last month”.',
    { code: 'plan_invalid' },
  );
}

/**
 * Run a validated plan.
 *
 * `$queryRaw` bypasses the tenant-isolation extension — it has no model to
 * attach a filter to — which is why the tenant filter is built into each
 * dataset's `FROM` by `compilePlan` rather than added here, and why the
 * isolation test runs a plan for one tenant against another's data.
 *
 * @param {ReturnType<typeof validatePlan>} plan
 * @param {string} tenantId
 */
export async function runWorkspacePlan(plan, tenantId) {
  const { sql, columns, limit } = compilePlan(plan, tenantId, { probe: true });

  // The probe row tells us whether the limit cut anything off; it is not shown.
  const rows = await prisma.$queryRaw(sql);
  const truncated = rows.length > limit;

  return buildTable(columns, truncated ? rows.slice(0, limit) : rows, { truncated });
}

/**
 * A few sentences on the result, checked against it.
 *
 * @returns {Promise<{ summary: string, source: 'model'|'computed', model?: string }>}
 */
export async function writeSummary({ question, table, figures, startAt = 0, signal }) {
  const fallback = { summary: plainSummary(table, figures), source: 'computed' };
  if (table.rowCount === 0) return fallback;

  const system = [
    'You write the summary paragraph at the top of a business report.',
    '',
    'Rules:',
    '- Two to four plain sentences. No headings, no bullet points, no markdown.',
    '- Use ONLY numbers that appear in the DATA or KEY FIGURES below, written the same way.',
    '- Do not calculate new numbers: no percentages, differences or averages that are not already given.',
    '- Do not guess at causes or recommend actions. Describe what the data shows.',
    '- If the data is cut off at a limit, say the figures cover only the rows shown.',
  ].join('\n');

  const user = [
    `QUESTION: ${question}`,
    '',
    'KEY FIGURES:',
    ...figures.map((f) => `- ${f.label}: ${f.value}${f.note ? ` (${f.note})` : ''}`),
    '',
    tableAsText(table, 50),
  ].join('\n');

  try {
    const completion = await complete({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
      maxTokens: 300,
      startAt,
      signal,
    });

    const summary = stripThinking(completion.text ?? '')
      .replace(/^#+\s.*$/gm, '')
      .replace(/\*\*/g, '')
      .trim();

    if (!summary) return fallback;

    const check = checkSummary(summary, table, figures);
    if (!check.ok) {
      log.warn(
        { unknown: check.unknown },
        'A report summary quoted numbers not in the data; using the computed one',
      );
      return fallback;
    }

    return { summary: summary.slice(0, 1500), source: 'model', model: completion.model };
  } catch (error) {
    // A missing paragraph is not worth failing a report over: the numbers are
    // the report, and the computed summary describes them accurately.
    log.warn({ err: error.message }, 'Could not write a report summary; using the computed one');
    return fallback;
  }
}

// =============================================================================

function plannerPrompt(today) {
  const ranges = referenceRanges(today);
  const [lastMonthFrom, lastMonthTo] = ranges.named['last month'];

  return [
    'You turn a question about a business’s AI-agent workspace into a JSON report plan.',
    `Today is ${ranges.today}. Dates go in "from" and "to" (YYYY-MM-DD, inclusive), never in "filters".`,
    'Use these ranges for relative dates:',
    ...Object.entries(ranges.named).map(([name, [from, to]]) => `  ${name}: from ${from} to ${to}`),
    '',
    'DATASETS:',
    describeCatalog(),
    '',
    'PLAN FORMAT (JSON object, nothing else):',
    '{',
    '  "title": "short report title",',
    '  "dataset": "<one dataset key>",',
    '  "mode": "aggregate" | "list",',
    '  "measures": ["<measure>", ...],            // aggregate only, 1-4',
    '  "groupBy": ["<dimension>", ...],           // aggregate only, 0-2',
    '  "filters": [{ "field": "<dimension>", "values": ["..."] }],',
    '  "from": "YYYY-MM-DD", "to": "YYYY-MM-DD",  // optional',
    '  "sort": { "by": "<measure or dimension>", "direction": "asc" | "desc" },  // optional',
    '  "limit": 200,                              // 1-1000',
    '  "chart": "bar" | "line" | "none"           // optional',
    '}',
    '',
    'Rules:',
    '- Use only the datasets, measures and dimensions listed. Nothing else exists.',
    '- "aggregate" counts or totals things; "list" returns individual rows (for "show me the …" questions).',
    '- For trends over time, group by day, week or month.',
    '- For "top N" questions, sort by the measure descending and set limit to N.',
    '- "filters" is only for the dimensions listed above, with their listed values.',
    '- In "list" mode, sort by one of that dataset’s list columns.',
    '- If the question cannot be answered from these datasets, reply with exactly: NO_REPORT: <one short reason>',
    '- Reply with the JSON only. No explanation, no markdown fence.',
    '',
    'EXAMPLES:',
    'Q: How many conversations per channel last month?',
    `{"title":"Conversations by channel, last month","dataset":"conversations","mode":"aggregate","measures":["conversations"],"groupBy":["channel"],"from":"${lastMonthFrom}","to":"${lastMonthTo}"}`,
    'Q: Show the 10 lowest-rated conversations',
    '{"title":"Lowest-rated conversations","dataset":"conversations","mode":"list","filters":[{"field":"rating","values":["1","2","3","4","5"]}],"sort":{"by":"rating","direction":"asc"},"limit":10}',
    'Q: Average rating per week on WhatsApp',
    '{"title":"Average WhatsApp rating by week","dataset":"conversations","mode":"aggregate","measures":["avg_rating"],"groupBy":["week"],"filters":[{"field":"channel","values":["WHATSAPP"]}]}',
  ].join('\n');
}

/**
 * Relative date ranges, worked out here rather than by the model.
 *
 * Asked to compute "this quarter" for a date in November, a real model
 * answered August to October. Date arithmetic is not something to delegate;
 * the model only has to pick the right name.
 */
export function referenceRanges(today) {
  const iso = (d) => d.toISOString().slice(0, 10);
  const at = (y, m, d) => new Date(Date.UTC(y, m, d));
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const d = today.getUTCDate();
  const q = Math.floor(m / 3) * 3;
  const weekday = (at(y, m, d).getUTCDay() + 6) % 7; // Monday = 0

  return {
    today: iso(at(y, m, d)),
    named: {
      today: [iso(at(y, m, d)), iso(at(y, m, d))],
      'this week': [iso(at(y, m, d - weekday)), iso(at(y, m, d))],
      'last week': [iso(at(y, m, d - weekday - 7)), iso(at(y, m, d - weekday - 1))],
      'last 7 days': [iso(at(y, m, d - 6)), iso(at(y, m, d))],
      'last 30 days': [iso(at(y, m, d - 29)), iso(at(y, m, d))],
      'this month': [iso(at(y, m, 1)), iso(at(y, m, d))],
      'last month': [iso(at(y, m - 1, 1)), iso(at(y, m, 0))],
      'this quarter': [iso(at(y, q, 1)), iso(at(y, m, d))],
      'last quarter': [iso(at(y, q - 3, 1)), iso(at(y, q, 0))],
      'this year': [iso(at(y, 0, 1)), iso(at(y, m, d))],
      'last year': [iso(at(y - 1, 0, 1)), iso(at(y - 1, 11, 31))],
    },
  };
}

/** Models fence JSON and add a sentence however they are asked not to. */
export function parseJson(text) {
  const unfenced = String(text)
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start === -1 || end <= start) throw new SyntaxError('No JSON object in the reply.');

  return JSON.parse(unfenced.slice(start, end + 1));
}
