/**
 * The result table every report is built from, and the decisions made from it
 * without a model (modules 28.02–28.04).
 *
 * A report has two halves. The **numbers** come from a query and are
 * deterministic: the same question on the same data gives the same table, the
 * same chart and the same key figures, in every format. The **prose** — a few
 * sentences on the cover — is the only part a model writes, and it is checked
 * against the numbers before it is used (`checkSummary`).
 *
 * Keeping the split this sharp is the point. A report is a document somebody
 * forwards to their manager; a chart a model chose to draw, or a total it
 * computed in its head, is a number nobody can vouch for.
 */

/**
 * @typedef {'integer'|'decimal'|'date'|'month'|'datetime'|'category'|'text'} ColumnType
 *
 * @typedef {object} Column
 * @property {string} key
 * @property {string} label
 * @property {ColumnType} type
 * @property {boolean} [additive]  summing it means something (a count, a total) — an average does not
 *
 * @typedef {object} ResultTable
 * @property {Column[]} columns
 * @property {Array<Record<string, unknown>>} rows
 * @property {number} rowCount
 * @property {boolean} truncated
 *
 * @typedef {object} ChartSpec
 * @property {'bar'|'line'} type
 * @property {string} labelKey
 * @property {string[]} seriesKeys
 */

const NUMERIC = new Set(['integer', 'decimal']);

export const isNumeric = (column) => NUMERIC.has(column.type);

/** The most rows a chart is drawn for. Past this it is a texture, not a chart. */
export const MAX_CHART_POINTS = 60;

/** The most series on one chart. A fourth line is where a reader stops reading. */
export const MAX_SERIES = 3;

// =============================================================================
//  Values
// =============================================================================

/**
 * Bring a value from either source into one shape.
 *
 * Postgres returns `NUMERIC` and `BIGINT` as strings and Prisma returns
 * aggregates as `BigInt` and `Decimal`. A report must not print `"120.50"` in
 * one format and `120.5` in another, so everything numeric becomes a `number`
 * here, once, before any renderer sees it.
 */
export function normaliseValue(value, type) {
  if (value === null || value === undefined) return null;

  if (NUMERIC.has(type)) {
    const n = typeof value === 'bigint' ? Number(value) : Number(String(value));
    if (!Number.isFinite(n)) return null;
    return type === 'integer' ? Math.round(n) : Math.round(n * 100) / 100;
  }

  if (type === 'datetime' || type === 'date') {
    const d = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(d.getTime()) ? String(value) : d;
  }

  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Column types for a result whose shape nobody declared — a customer's own
 * database.
 *
 * Decided from the values, not the column names: `total` might be text and
 * `id` is a number nobody wants summed. A column of ids is still marked
 * numeric here; `chooseChart` is what declines to chart it.
 *
 * @param {string[]} names
 * @param {Array<Record<string, unknown>>} rows
 * @returns {Column[]}
 */
export function inferColumns(names, rows) {
  return names.map((name) => {
    const values = rows.map((row) => row[name]).filter((v) => v !== null && v !== undefined && v !== '');

    let type = 'text';
    if (values.length > 0) {
      if (values.every((v) => v instanceof Date)) {
        type = values.every(isMidnightUtc) ? 'date' : 'datetime';
      } else if (values.every(isNumberLike)) {
        type = values.every((v) => Number.isInteger(Number(v))) ? 'integer' : 'decimal';
      } else if (values.every((v) => typeof v === 'boolean')) {
        type = 'category';
      }
    }

    return { key: name, label: humanise(name), type, additive: false };
  });
}

function isNumberLike(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'bigint') return true;
  // Postgres NUMERIC arrives as a string. A leading zero is a code, not a number.
  return typeof value === 'string' && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value.trim());
}

function isMidnightUtc(date) {
  return date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0;
}

/** `customer_name` → `Customer name`. */
export function humanise(name) {
  const spaced = String(name)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : String(name);
}

/**
 * @param {Column[]} columns
 * @param {Array<Record<string, unknown>>} rows
 * @param {{ truncated?: boolean, rowCount?: number }} [meta]
 * @returns {ResultTable}
 */
export function buildTable(columns, rows, meta = {}) {
  const normalised = rows.map((row) =>
    Object.fromEntries(columns.map((column) => [column.key, normaliseValue(row[column.key], column.type)])),
  );

  return {
    columns,
    rows: normalised,
    rowCount: meta.rowCount ?? normalised.length,
    truncated: Boolean(meta.truncated),
  };
}

// =============================================================================
//  Formatting — one place, so every format prints the same thing
// =============================================================================

const integerFormat = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const decimalFormat = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * @param {unknown} value
 * @param {ColumnType} type
 */
export function formatValue(value, type) {
  if (value === null || value === undefined || value === '') return '';

  switch (type) {
    case 'integer':
      return integerFormat.format(Number(value));
    case 'decimal':
      return decimalFormat.format(Number(value));
    case 'date':
      return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
    case 'datetime':
      return value instanceof Date ? value.toISOString().slice(0, 16).replace('T', ' ') : String(value);
    case 'month': {
      const match = /^(\d{4})-(\d{2})/.exec(String(value));
      return match ? `${MONTHS[Number(match[2]) - 1]} ${match[1]}` : String(value);
    }
    default:
      return String(value);
  }
}

// =============================================================================
//  The chart
// =============================================================================

/**
 * Whether to draw a chart, and of what.
 *
 * A chart is drawn only when the table *is* a chart: one column of labels and
 * one to three columns of numbers. A listing of conversations with a rating
 * column is not a chart of ratings, and drawing one anyway is the most common
 * way generated reports end up looking confident and meaning nothing.
 *
 * Time on the label axis is a line; anything else is bars.
 *
 * @param {ResultTable} table
 * @param {{ preference?: 'bar'|'line'|'none' }} [options]
 * @returns {ChartSpec|null}
 */
export function chooseChart(table, { preference } = {}) {
  if (preference === 'none') return null;
  if (table.rows.length < 2 || table.rows.length > MAX_CHART_POINTS) return null;

  const labels = table.columns.filter((column) => !isNumeric(column));
  const series = table.columns.filter(isNumeric);

  if (labels.length !== 1 || series.length === 0) return null;

  const label = labels[0];
  // An id column, or anything else with a distinct value on every row and no
  // meaning as a magnitude, is not worth a chart.
  const candidates = series.filter((column) => !/(^|_)id$/i.test(column.key));
  if (candidates.length === 0) return null;

  /*
   * Only series measured alike share an axis. A count of conversations and an
   * average rating out of five on one chart flattens the rating to a line
   * along the bottom; the rating is still in the table, where it can be read.
   */
  const first = candidates[0];
  const seriesKeys = candidates
    .filter((column) => column.type === first.type && Boolean(column.additive) === Boolean(first.additive))
    .slice(0, MAX_SERIES)
    .map((column) => column.key);

  const isTime = ['date', 'month', 'datetime'].includes(label.type);
  const fallback = isTime ? 'line' : 'bar';
  const type = preference === 'bar' || preference === 'line' ? preference : fallback;

  return { type, labelKey: label.key, seriesKeys };
}

// =============================================================================
//  Key figures — computed, never generated
// =============================================================================

/**
 * @param {ResultTable} table
 * @param {ChartSpec|null} chart
 * @returns {Array<{ label: string, value: string, note?: string }>}
 */
export function keyFigures(table, chart) {
  const figures = [
    {
      label: 'Rows',
      value: integerFormat.format(table.rowCount),
      note: table.truncated ? 'limit reached' : undefined,
    },
  ];

  /*
   * A single row is an answer, not a series: "how many conversations this
   * month" comes back as one row of totals, and each of those totals is the
   * figure worth showing.
   */
  if (table.rows.length === 1) {
    for (const column of table.columns.filter(isNumeric).slice(0, 3)) {
      figures.push({ label: column.label, value: formatValue(table.rows[0][column.key], column.type) });
    }
    return figures;
  }

  /*
   * Highest and lowest only mean something along the chart's axis. In a
   * listing — conversations with a rating column — "the lowest rating" is a
   * row, not a finding, so nothing past the row count is offered.
   */
  const seriesKey = chart?.seriesKeys[0];
  if (!seriesKey || table.rows.length === 0) return figures;

  const column = table.columns.find((c) => c.key === seriesKey);
  const labelColumn = chart ? table.columns.find((c) => c.key === chart.labelKey) : null;

  const withValues = table.rows.filter((row) => typeof row[seriesKey] === 'number');
  if (withValues.length === 0) return figures;

  if (column.additive) {
    const total = withValues.reduce((sum, row) => sum + row[seriesKey], 0);
    figures.push({ label: `Total ${column.label.toLowerCase()}`, value: formatValue(total, column.type) });
  }

  if (withValues.length > 1) {
    const max = withValues.reduce((best, row) => (row[seriesKey] > best[seriesKey] ? row : best));
    const min = withValues.reduce((best, row) => (row[seriesKey] < best[seriesKey] ? row : best));

    figures.push({
      label: `Highest ${column.label.toLowerCase()}`,
      value: formatValue(max[seriesKey], column.type),
      note: labelColumn ? formatValue(max[labelColumn.key], labelColumn.type) : undefined,
    });
    figures.push({
      label: `Lowest ${column.label.toLowerCase()}`,
      value: formatValue(min[seriesKey], column.type),
      note: labelColumn ? formatValue(min[labelColumn.key], labelColumn.type) : undefined,
    });
  }

  return figures.slice(0, 4);
}

/**
 * The summary used when the model's is unavailable or fails the check.
 *
 * Plain on purpose. It says what the table says and nothing more, which is
 * also what the model is asked to do; this is the floor it has to beat.
 */
export function plainSummary(table, figures) {
  if (table.rowCount === 0) return 'The query returned no rows for this question.';

  const parts = [`The query returned ${figures[0].value} row${table.rowCount === 1 ? '' : 's'}.`];
  const total = figures.find((f) => f.label.startsWith('Total'));
  const high = figures.find((f) => f.label.startsWith('Highest'));
  const low = figures.find((f) => f.label.startsWith('Lowest'));

  if (total) parts.push(`${total.label} across them is ${total.value}.`);
  if (high && low) {
    parts.push(
      `${high.label} is ${high.value}${high.note ? ` (${high.note})` : ''}; ` +
        `the lowest is ${low.value}${low.note ? ` (${low.note})` : ''}.`,
    );
  }
  if (table.truncated) {
    parts.push('The result was cut off at the row limit, so totals cover only the rows shown.');
  }

  return parts.join(' ');
}

/**
 * The table as text for a model to read — the same shape the Phase 24 agent
 * reads, so both see data the same way.
 *
 * @param {ResultTable} table
 * @param {number} [limit]
 */
export function tableAsText(table, limit = 50) {
  const header = table.columns.map((c) => c.label).join(' | ');
  const rows = table.rows
    .slice(0, limit)
    .map((row) => table.columns.map((c) => formatValue(row[c.key], c.type)).join(' | '));

  return [
    `DATA (${table.rowCount} rows${table.rows.length > limit ? `, first ${limit} shown` : ''}${table.truncated ? ', truncated at the limit' : ''}):`,
    header,
    ...rows,
  ].join('\n');
}

/**
 * Does every number in the model's summary appear in the data?
 *
 * Not proof the prose is right — "rose" against a falling series would pass —
 * but it catches the failure that matters most: a model inventing a figure,
 * or doing arithmetic and getting it wrong, in a document somebody will quote.
 * A number it cannot find sends the report out with `plainSummary` instead.
 *
 * Small integers are allowed through: "the top 3", "over 2 weeks" are words,
 * not claims about the data.
 *
 * @param {string} summary
 * @param {ResultTable} table
 * @param {Array<{value: string, note?: string}>} figures
 */
export function checkSummary(summary, table, figures) {
  const known = new Set();

  const addNumbersFrom = (text) => {
    for (const match of String(text).matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
      const n = Number(match[0].replace(/,/g, ''));
      if (Number.isFinite(n)) {
        known.add(n);
        known.add(Math.round(n));
        known.add(Math.round(n * 10) / 10);
      }
    }
  };

  for (const row of table.rows) {
    for (const column of table.columns) {
      addNumbersFrom(formatValue(row[column.key], column.type));
      if (typeof row[column.key] === 'number') known.add(row[column.key]);
    }
  }
  for (const figure of figures) {
    addNumbersFrom(figure.value);
    if (figure.note) addNumbersFrom(figure.note);
  }
  known.add(table.rowCount);

  const unknown = [];
  for (const match of String(summary).matchAll(/-?\d[\d,]*(?:\.\d+)?%?/g)) {
    const raw = match[0];
    if (raw.endsWith('%')) {
      // A percentage the model computed. There is no column it could have
      // come from unless the data already had it.
      const n = Number(raw.slice(0, -1).replace(/,/g, ''));
      if (!known.has(n)) unknown.push(raw);
      continue;
    }

    const n = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(n)) continue;
    if (Number.isInteger(n) && Math.abs(n) <= 10) continue;
    if (!known.has(n) && !known.has(Math.round(n * 10) / 10)) unknown.push(raw);
  }

  return { ok: unknown.length === 0, unknown };
}
