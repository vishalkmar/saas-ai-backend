import { Prisma } from '@prisma/client';
import { z } from 'zod';

/**
 * What a tenant can report on about its own workspace (module 28.01).
 *
 * ## Why a catalog and not SQL
 *
 * Phase 24 lets a model write SQL against a *customer's* database, behind three
 * layers of defence, because there is no other way to query a schema we have
 * never seen. This is the opposite case. The data is ours, in our database,
 * next to every other customer's — and a model writing SQL here would be one
 * missed `WHERE tenant_id` away from a cross-tenant leak.
 *
 * So the model never writes SQL for workspace reports. It fills in a small
 * **plan** — which dataset, which measures, grouped by what, filtered how — and
 * this file turns a validated plan into SQL from fixed fragments. Every
 * identifier comes from the tables below; every value the model chose is a
 * bound parameter; and the tenant filter is part of each dataset's `FROM`, not
 * something the plan can add or leave out.
 *
 * ## What is deliberately not here
 *
 * - **What a conversation cost us** (`usage_records.cost_minor`). That is the
 *   platform's margin, not the customer's data.
 * - **Other people's identities.** End-user names appear only in listings of
 *   the tenant's own conversations, which they can already see in the
 *   dashboard.
 */

/**
 * @typedef {object} Dimension
 * @property {string} label
 * @property {string} sql                     a fixed SQL expression
 * @property {import('./table.js').ColumnType} type
 * @property {string[]} [values]              when present, a filter must use one of these
 * @property {boolean} [time]                 a time bucket — cannot be filtered on, use `from`/`to`
 *
 * @typedef {object} Measure
 * @property {string} label
 * @property {string} sql
 * @property {'integer'|'decimal'} type
 * @property {boolean} additive
 *
 * @typedef {object} Dataset
 * @property {string} label
 * @property {string} description             what the model is told it holds
 * @property {(tenantId: string) => Prisma.Sql} from    FROM … WHERE <tenant filter>
 * @property {string} dateColumn
 * @property {Record<string, Dimension>} dimensions
 * @property {Record<string, Measure>} measures
 * @property {Record<string, { label: string, sql: string, type: import('./table.js').ColumnType }>} listColumns
 * @property {string} defaultListSort
 */

const CHANNELS = ['WEB_WIDGET', 'API', 'WHATSAPP', 'EMAIL', 'VOICE', 'PLAYGROUND'];
const CONVERSATION_STATUSES = ['OPEN', 'CLOSED', 'ESCALATED', 'FAILED'];
const ROLES = ['USER', 'ASSISTANT', 'SYSTEM', 'TOOL'];
const FEEDBACK = ['POSITIVE', 'NEGATIVE', 'NONE'];
const METRICS = [
  'MESSAGES',
  'TOKENS_IN',
  'TOKENS_OUT',
  'CALL_MINUTES',
  'STORAGE_MB',
  'DOCUMENTS_INGESTED',
  'REPORTS_GENERATED',
  'EMBEDDINGS',
];
const SOURCE_TYPES = [
  'PDF',
  'DOCX',
  'XLSX',
  'CSV',
  'PPTX',
  'IMAGE',
  'AUDIO',
  'VIDEO',
  'WEBPAGE',
  'RAW_TEXT',
  'HTML_SNIPPET',
  'RECORD',
];
const SOURCE_STATUSES = [
  'UPLOADED',
  'SCANNING',
  'PARSING',
  'CHUNKING',
  'EMBEDDING',
  'INDEXED',
  'FAILED',
  'ARCHIVED',
];

/** Day, week and month buckets on a timestamp column. UTC, like billing. */
function timeDimensions(column) {
  return {
    day: {
      label: 'Day',
      sql: `to_char(date_trunc('day', ${column}), 'YYYY-MM-DD')`,
      type: 'date',
      time: true,
    },
    week: {
      label: 'Week starting',
      sql: `to_char(date_trunc('week', ${column}), 'YYYY-MM-DD')`,
      type: 'date',
      time: true,
    },
    month: {
      label: 'Month',
      sql: `to_char(date_trunc('month', ${column}), 'YYYY-MM')`,
      type: 'month',
      time: true,
    },
  };
}

/** @type {Record<string, Dataset>} */
export const DATASETS = {
  conversations: {
    label: 'Conversations',
    description:
      'One row per conversation with an agent, on any channel (chat widget, WhatsApp, email, voice, API, playground).',
    from: (tenantId) => Prisma.sql`
      FROM conversations c
      JOIN agents a ON a.id = c.agent_id AND a.tenant_id = ${tenantId}::uuid
      WHERE c.tenant_id = ${tenantId}::uuid`,
    dateColumn: 'c.started_at',
    dimensions: {
      ...timeDimensions('c.started_at'),
      channel: { label: 'Channel', sql: 'c.channel::text', type: 'category', values: CHANNELS },
      status: { label: 'Status', sql: 'c.status::text', type: 'category', values: CONVERSATION_STATUSES },
      agent: { label: 'Agent', sql: 'a.name', type: 'category' },
      rating: {
        label: 'Rating',
        sql: "COALESCE(c.rating::text, 'unrated')",
        type: 'category',
        values: ['1', '2', '3', '4', '5', 'unrated'],
      },
    },
    measures: {
      conversations: { label: 'Conversations', sql: 'COUNT(*)', type: 'integer', additive: true },
      messages: {
        label: 'Messages',
        sql: 'COALESCE(SUM(c.message_count), 0)',
        type: 'integer',
        additive: true,
      },
      avg_messages: {
        label: 'Messages per conversation',
        sql: 'AVG(c.message_count)',
        type: 'decimal',
        additive: false,
      },
      avg_rating: { label: 'Average rating', sql: 'AVG(c.rating)', type: 'decimal', additive: false },
      rated: { label: 'Rated conversations', sql: 'COUNT(c.rating)', type: 'integer', additive: true },
      call_minutes: {
        label: 'Call minutes',
        sql: 'COALESCE(SUM(c.call_duration_seconds), 0) / 60.0',
        type: 'decimal',
        additive: true,
      },
    },
    listColumns: {
      started_at: { label: 'Started', sql: 'c.started_at', type: 'datetime' },
      agent: { label: 'Agent', sql: 'a.name', type: 'category' },
      channel: { label: 'Channel', sql: 'c.channel::text', type: 'category' },
      status: { label: 'Status', sql: 'c.status::text', type: 'category' },
      messages: { label: 'Messages', sql: 'c.message_count', type: 'integer' },
      rating: { label: 'Rating', sql: 'c.rating', type: 'integer' },
      end_user: {
        label: 'End user',
        sql: "COALESCE(c.end_user_name, c.end_user_identifier, '')",
        type: 'text',
      },
    },
    defaultListSort: 'started_at',
  },

  messages: {
    label: 'Messages',
    description:
      'One row per message inside a conversation — what end users asked (role USER) and what the agent answered (role ASSISTANT).',
    from: (tenantId) => Prisma.sql`
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = ${tenantId}::uuid
      JOIN agents a ON a.id = c.agent_id AND a.tenant_id = ${tenantId}::uuid
      WHERE m.tenant_id = ${tenantId}::uuid`,
    dateColumn: 'm.created_at',
    dimensions: {
      ...timeDimensions('m.created_at'),
      role: { label: 'Role', sql: 'm.role::text', type: 'category', values: ROLES },
      feedback: {
        label: 'Feedback',
        sql: "COALESCE(m.feedback::text, 'NONE')",
        type: 'category',
        values: FEEDBACK,
      },
      channel: { label: 'Channel', sql: 'c.channel::text', type: 'category', values: CHANNELS },
      agent: { label: 'Agent', sql: 'a.name', type: 'category' },
    },
    measures: {
      messages: { label: 'Messages', sql: 'COUNT(*)', type: 'integer', additive: true },
      tokens_in: {
        label: 'Tokens in',
        sql: 'COALESCE(SUM(m.tokens_in), 0)',
        type: 'integer',
        additive: true,
      },
      tokens_out: {
        label: 'Tokens out',
        sql: 'COALESCE(SUM(m.tokens_out), 0)',
        type: 'integer',
        additive: true,
      },
      avg_latency_ms: {
        label: 'Average response time (ms)',
        sql: 'AVG(m.latency_ms)',
        type: 'decimal',
        additive: false,
      },
      positive: {
        label: 'Thumbs up',
        sql: "COUNT(*) FILTER (WHERE m.feedback = 'POSITIVE')",
        type: 'integer',
        additive: true,
      },
      negative: {
        label: 'Thumbs down',
        sql: "COUNT(*) FILTER (WHERE m.feedback = 'NEGATIVE')",
        type: 'integer',
        additive: true,
      },
    },
    listColumns: {
      created_at: { label: 'Sent', sql: 'm.created_at', type: 'datetime' },
      agent: { label: 'Agent', sql: 'a.name', type: 'category' },
      channel: { label: 'Channel', sql: 'c.channel::text', type: 'category' },
      role: { label: 'Role', sql: 'm.role::text', type: 'category' },
      content: { label: 'Message', sql: 'left(m.content, 300)', type: 'text' },
      feedback: { label: 'Feedback', sql: "COALESCE(m.feedback::text, '')", type: 'category' },
    },
    defaultListSort: 'created_at',
  },

  usage: {
    label: 'Usage',
    description:
      'Metered usage events: messages, tokens, call minutes, documents ingested, reports generated.',
    from: (tenantId) => Prisma.sql`
      FROM usage_records u
      LEFT JOIN agents a ON a.id = u.agent_id AND a.tenant_id = ${tenantId}::uuid
      WHERE u.tenant_id = ${tenantId}::uuid`,
    dateColumn: 'u.occurred_at',
    dimensions: {
      ...timeDimensions('u.occurred_at'),
      metric: { label: 'Metric', sql: 'u.metric::text', type: 'category', values: METRICS },
      agent: { label: 'Agent', sql: "COALESCE(a.name, '(workspace)')", type: 'category' },
    },
    measures: {
      quantity: { label: 'Quantity', sql: 'COALESCE(SUM(u.quantity), 0)', type: 'integer', additive: true },
      events: { label: 'Events', sql: 'COUNT(*)', type: 'integer', additive: true },
    },
    listColumns: {
      occurred_at: { label: 'When', sql: 'u.occurred_at', type: 'datetime' },
      metric: { label: 'Metric', sql: 'u.metric::text', type: 'category' },
      quantity: { label: 'Quantity', sql: 'u.quantity', type: 'integer' },
      unit: { label: 'Unit', sql: 'u.unit', type: 'text' },
      agent: { label: 'Agent', sql: "COALESCE(a.name, '')", type: 'category' },
    },
    defaultListSort: 'occurred_at',
  },

  knowledge: {
    label: 'Knowledge sources',
    description: 'Documents, recordings and websites the agents were trained on, and what became of them.',
    from: (tenantId) => Prisma.sql`
      FROM data_sources d
      JOIN agents a ON a.id = d.agent_id AND a.tenant_id = ${tenantId}::uuid
      WHERE d.tenant_id = ${tenantId}::uuid AND d.deleted_at IS NULL`,
    dateColumn: 'd.created_at',
    dimensions: {
      ...timeDimensions('d.created_at'),
      type: { label: 'Type', sql: 'd.type::text', type: 'category', values: SOURCE_TYPES },
      status: { label: 'Status', sql: 'd.status::text', type: 'category', values: SOURCE_STATUSES },
      agent: { label: 'Agent', sql: 'a.name', type: 'category' },
    },
    measures: {
      sources: { label: 'Sources', sql: 'COUNT(*)', type: 'integer', additive: true },
      chunks: { label: 'Passages', sql: 'COALESCE(SUM(d.chunk_count), 0)', type: 'integer', additive: true },
      pages: { label: 'Pages', sql: 'COALESCE(SUM(d.page_count), 0)', type: 'integer', additive: true },
      size_mb: {
        label: 'Size (MB)',
        sql: 'COALESCE(SUM(d.size_bytes), 0) / 1048576.0',
        type: 'decimal',
        additive: true,
      },
    },
    listColumns: {
      name: { label: 'Name', sql: 'd.name', type: 'text' },
      agent: { label: 'Agent', sql: 'a.name', type: 'category' },
      type: { label: 'Type', sql: 'd.type::text', type: 'category' },
      status: { label: 'Status', sql: 'd.status::text', type: 'category' },
      chunks: { label: 'Passages', sql: 'd.chunk_count', type: 'integer' },
      size_mb: {
        label: 'Size (MB)',
        sql: 'round(COALESCE(d.size_bytes, 0) / 1048576.0, 2)',
        type: 'decimal',
      },
      created_at: { label: 'Added', sql: 'd.created_at', type: 'datetime' },
    },
    defaultListSort: 'created_at',
  },
};

export const DATASET_KEYS = Object.keys(DATASETS);

/** The hard ceiling on rows in any report, whatever the plan asks for. */
export const MAX_REPORT_ROWS = 1000;

// =============================================================================
//  The plan
// =============================================================================

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');

/**
 * The shape a model is asked to produce. Strict, so a field the model invents
 * is an error the repair step can report back, not something silently ignored.
 */
export const planSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    dataset: z.enum(/** @type {[string, ...string[]]} */ (DATASET_KEYS)),
    mode: z.enum(['aggregate', 'list']).default('aggregate'),
    measures: z.array(z.string()).max(4).default([]),
    groupBy: z.array(z.string()).max(2).default([]),
    filters: z
      .array(z.object({ field: z.string(), values: z.array(z.string().max(120)).min(1).max(20) }).strict())
      .max(5)
      .default([]),
    from: isoDate.optional(),
    to: isoDate.optional(),
    sort: z
      .object({ by: z.string(), direction: z.enum(['asc', 'desc']).default('desc') })
      .strict()
      .optional(),
    limit: z.number().int().min(1).max(MAX_REPORT_ROWS).default(200),
    chart: z.enum(['bar', 'line', 'none']).optional(),
  })
  .strict();

export class PlanError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(problems.join(' '));
    this.name = 'PlanError';
    this.problems = problems;
  }
}

/**
 * Validate a plan against the catalog.
 *
 * Zod checks the shape; this checks the meaning. Each problem is written as an
 * instruction ("`foo` is not a measure of messages; use one of …") because the
 * list goes back to the model verbatim when it gets a second attempt.
 *
 * @param {unknown} raw
 * @returns {z.infer<typeof planSchema>}
 */
export function validatePlan(raw) {
  const parsed = planSchema.safeParse(normaliseDraft(raw));
  if (!parsed.success) {
    throw new PlanError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'plan'}: ${issue.message}.`),
    );
  }

  const plan = parsed.data;
  const dataset = DATASETS[plan.dataset];
  const problems = [];
  const list = (object) => Object.keys(object).join(', ');

  if (plan.mode === 'aggregate') {
    if (plan.measures.length === 0) {
      problems.push(
        `An aggregate report needs at least one measure; ${plan.dataset} has: ${list(dataset.measures)}.`,
      );
    }
    for (const measure of plan.measures) {
      if (!Object.hasOwn(dataset.measures, measure)) {
        problems.push(
          `\`${measure}\` is not a measure of ${plan.dataset}; use one of: ${list(dataset.measures)}.`,
        );
      }
    }
    for (const dimension of plan.groupBy) {
      if (!Object.hasOwn(dataset.dimensions, dimension)) {
        problems.push(
          `\`${dimension}\` cannot be grouped by in ${plan.dataset}; use one of: ${list(dataset.dimensions)}.`,
        );
      }
    }
    if (new Set(plan.groupBy).size !== plan.groupBy.length) {
      problems.push('groupBy lists the same field twice.');
    }
    if (plan.groupBy.filter((d) => dataset.dimensions[d]?.time).length > 1) {
      problems.push('Group by at most one of day, week or month.');
    }
  }

  for (const filter of plan.filters) {
    // Own keys only: `constructor` or `__proto__` is not a dimension (security phase).
    const dimension = Object.hasOwn(dataset.dimensions, filter.field) ? dataset.dimensions[filter.field] : undefined;
    if (!dimension || dimension.time) {
      const filterable = Object.entries(dataset.dimensions)
        .filter(([, d]) => !d.time)
        .map(([key]) => key)
        .join(', ');
      problems.push(
        `\`${filter.field}\` cannot be filtered on in ${plan.dataset}; use one of: ${filterable}${
          dimension?.time ? ' (use `from` and `to` for dates).' : '.'
        }`,
      );
      continue;
    }

    if (dimension.values) {
      const allowed = new Set(dimension.values);
      const bad = filter.values.filter((v) => !allowed.has(normaliseValue(v, dimension)));
      if (bad.length > 0) {
        problems.push(
          `${filter.field} must be one of: ${dimension.values.join(', ')} (got ${bad.join(', ')}).`,
        );
      }
    }
  }

  if (plan.from && plan.to && plan.from > plan.to) problems.push('`from` is after `to`.');

  if (plan.sort) {
    const sortable =
      plan.mode === 'aggregate' ? [...plan.groupBy, ...plan.measures] : Object.keys(dataset.listColumns);
    if (!sortable.includes(plan.sort.by)) {
      problems.push(
        `\`${plan.sort.by}\` is not a column of this result; sort by one of: ${sortable.join(', ')}.`,
      );
    }
  }

  if (problems.length > 0) throw new PlanError(problems);

  return {
    ...plan,
    filters: plan.filters.map((filter) => ({
      ...filter,
      values: filter.values.map((v) => normaliseValue(v, dataset.dimensions[filter.field])),
    })),
  };
}

const DATE_FIELD =
  /^(date|dates|day|week|month|period|time|timestamp|created_at|started_at|occurred_at|sent_at)$/i;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

/**
 * Repair the two mistakes models make most often, before validating.
 *
 * Both were seen against real models, repeatedly, and both have exactly one
 * sensible reading — so spending another model call to have them corrected
 * would be paying to be told what is already obvious:
 *
 * 1. **A date range written as a filter** — `{ field: "started_at", values:
 *    ["2026-10-01", "2026-10-31"] }`, or `{ from, to }` inside `filters`. It is
 *    moved to the plan's own `from` and `to`.
 * 2. **A list sorted by a near-miss name** — `avg_rating` on a listing whose
 *    column is `rating`. Taken only when exactly one list column matches.
 *
 * Nothing here can make a plan valid in a way the catalog does not allow:
 * everything it produces still goes through the full validation below, and
 * anything it does not recognise is left for that validation to reject.
 */
export function normaliseDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;

  const draft = { ...raw };
  const dataset = DATASETS[draft.dataset];

  if (Array.isArray(draft.filters)) {
    const kept = [];
    for (const filter of draft.filters) {
      if (!filter || typeof filter !== 'object') {
        kept.push(filter);
        continue;
      }

      const isRange = (typeof filter.from === 'string' || typeof filter.to === 'string') && !filter.values;
      const allDates =
        Array.isArray(filter.values) &&
        filter.values.length > 0 &&
        filter.values.every((v) => ISO_DAY.test(String(v)));
      const isDateField =
        typeof filter.field === 'string' &&
        (DATE_FIELD.test(filter.field) || Boolean(dataset?.dimensions[filter.field]?.time));

      if (isRange) {
        draft.from ??= filter.from?.slice(0, 10);
        draft.to ??= filter.to?.slice(0, 10);
      } else if (isDateField && allDates) {
        const sorted = filter.values.map((v) => String(v).slice(0, 10)).sort();
        draft.from ??= sorted[0];
        draft.to ??= sorted.at(-1);
      } else {
        kept.push(filter);
      }
    }
    draft.filters = kept;
  }

  if (dataset && draft.mode === 'list' && draft.sort && typeof draft.sort.by === 'string') {
    const by = draft.sort.by.toLowerCase();
    const columns = Object.keys(dataset.listColumns);
    if (!columns.includes(by)) {
      const near = columns.filter((key) => by.includes(key) || key.includes(by));
      if (near.length === 1) draft.sort = { ...draft.sort, by: near[0] };
    }
  }

  return draft;
}

/** `whatsapp` → `WHATSAPP` for enum-valued fields; agent names are left alone. */
function normaliseValue(value, dimension) {
  if (!dimension.values) return String(value).trim();
  const trimmed = String(value).trim();
  return dimension.values.find((v) => v.toLowerCase() === trimmed.toLowerCase()) ?? trimmed;
}

// =============================================================================
//  Plan → SQL
// =============================================================================

/**
 * Compile a validated plan for one tenant.
 *
 * Every `Prisma.raw` below is a string from the catalog above, never from the
 * plan: the plan only ever selects *which* fixed fragment is used. Values the
 * plan supplied — filter values, dates, the limit — go through `Prisma.sql`
 * placeholders and reach Postgres as bound parameters.
 *
 * `probe` fetches one row past the limit, so the caller can tell a result that
 * fitted from one that was cut off — and say so in the report.
 *
 * @param {ReturnType<typeof validatePlan>} plan
 * @param {string} tenantId
 * @param {{ probe?: boolean }} [options]
 * @returns {{ sql: Prisma.Sql, columns: import('./table.js').Column[], limit: number }}
 */
export function compilePlan(plan, tenantId, { probe = false } = {}) {
  if (!tenantId) throw new Error('compilePlan needs a tenant.');

  const dataset = DATASETS[plan.dataset];
  const where = [];

  if (plan.from) where.push(Prisma.sql`AND ${Prisma.raw(dataset.dateColumn)} >= ${plan.from}::date`);
  // `to` is inclusive of the whole day a person named.
  if (plan.to) where.push(Prisma.sql`AND ${Prisma.raw(dataset.dateColumn)} < (${plan.to}::date + 1)`);

  for (const filter of plan.filters) {
    const dimension = dataset.dimensions[filter.field];
    if (dimension.values) {
      where.push(Prisma.sql`AND ${Prisma.raw(dimension.sql)} IN (${Prisma.join(filter.values)})`);
    } else {
      // Free-text (agent names): case-insensitive, still parameterised.
      const lowered = filter.values.map((v) => v.toLowerCase());
      where.push(Prisma.sql`AND lower(${Prisma.raw(dimension.sql)}) IN (${Prisma.join(lowered)})`);
    }
  }

  const filters = where.length > 0 ? Prisma.join(where, ' ') : Prisma.empty;
  const limit = Math.min(plan.limit, MAX_REPORT_ROWS);
  const fetch = probe ? limit + 1 : limit;
  const direction = Prisma.raw(plan.sort?.direction === 'asc' ? 'ASC' : 'DESC');

  if (plan.mode === 'list') {
    const entries = Object.entries(dataset.listColumns);
    const select = Prisma.raw(entries.map(([key, column]) => `${column.sql} AS "${key}"`).join(', '));
    const sortKey = plan.sort?.by ?? dataset.defaultListSort;
    const order = Prisma.raw(`"${sortKey}"`);
    // Default listing order is newest first; an explicit sort says otherwise.
    const listDirection = plan.sort ? direction : Prisma.raw('DESC');

    return {
      sql: Prisma.sql`SELECT ${select} ${dataset.from(tenantId)} ${filters} ORDER BY ${order} ${listDirection} NULLS LAST LIMIT ${fetch}`,
      columns: entries.map(([key, column]) => ({
        key,
        label: column.label,
        type: column.type,
        additive: false,
      })),
      limit,
    };
  }

  const dimensionEntries = plan.groupBy.map((key) => [key, dataset.dimensions[key]]);
  const measureEntries = plan.measures.map((key) => [key, dataset.measures[key]]);

  const select = Prisma.raw(
    [
      ...dimensionEntries.map(([key, d]) => `${d.sql} AS "${key}"`),
      ...measureEntries.map(([key, m]) => `${m.sql} AS "${key}"`),
    ].join(', '),
  );

  const groupBy =
    dimensionEntries.length > 0
      ? Prisma.raw(`GROUP BY ${dimensionEntries.map((_, i) => String(i + 1)).join(', ')}`)
      : Prisma.empty;

  /*
   * Ordering. A time bucket is read left to right, so it sorts ascending; a
   * ranking ("which channel had most") sorts by the first measure, descending.
   * An explicit sort in the plan overrides both.
   */
  let order;
  if (plan.sort) {
    order = Prisma.sql`ORDER BY ${Prisma.raw(`"${plan.sort.by}"`)} ${direction} NULLS LAST`;
  } else {
    const time = dimensionEntries.find(([, d]) => d.time);
    if (time) order = Prisma.raw(`ORDER BY "${time[0]}" ASC`);
    else if (dimensionEntries.length > 0) {
      order = Prisma.raw(`ORDER BY "${measureEntries[0][0]}" DESC NULLS LAST`);
    } else order = Prisma.empty;
  }

  return {
    sql: Prisma.sql`SELECT ${select} ${dataset.from(tenantId)} ${filters} ${groupBy} ${order} LIMIT ${fetch}`,
    limit,
    columns: [
      ...dimensionEntries.map(([key, d]) => ({ key, label: d.label, type: d.type, additive: false })),
      ...measureEntries.map(([key, m]) => ({ key, label: m.label, type: m.type, additive: m.additive })),
    ],
  };
}

/**
 * The catalog as the model reads it: compact, and only what a plan may name.
 */
export function describeCatalog() {
  return Object.entries(DATASETS)
    .map(([key, dataset]) => {
      const dims = Object.entries(dataset.dimensions)
        .map(([name, d]) => (d.values ? `${name} (${d.values.join('|')})` : name))
        .join(', ');
      return [
        `- ${key}: ${dataset.description}`,
        `    measures: ${Object.keys(dataset.measures).join(', ')}`,
        `    groupBy / filters: ${dims}`,
        `    list columns: ${Object.keys(dataset.listColumns).join(', ')}`,
      ].join('\n');
    })
    .join('\n');
}
