import { describe, expect, it } from 'vitest';

import { parseJson } from '../../src/services/report-planner.service.js';
import {
  buildTable,
  checkSummary,
  chooseChart,
  inferColumns,
  keyFigures,
  plainSummary,
} from '../../src/lib/reports/table.js';
import {
  compilePlan,
  DATASETS,
  describeCatalog,
  MAX_REPORT_ROWS,
  PlanError,
  validatePlan,
} from '../../src/lib/reports/workspace-datasets.js';

/**
 * Phase 28, module 28.01 — from a plan to SQL, without the model ever writing
 * SQL against the platform's own database.
 *
 * The property that matters most is tested first: whatever a plan says, the
 * compiled statement filters every table it reads by the tenant, and nothing
 * the plan supplied reaches the SQL text — only the parameter list.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';

const plan = (overrides = {}) =>
  validatePlan({
    title: 'Conversations by channel',
    dataset: 'conversations',
    mode: 'aggregate',
    measures: ['conversations'],
    groupBy: ['channel'],
    ...overrides,
  });

/** Prisma.Sql → the text and the bound values. */
const compiled = (p) => {
  const { sql, columns, limit } = compilePlan(p, TENANT);
  return { text: sql.text, values: sql.values, columns, limit };
};

// =============================================================================

describe('tenant isolation in compiled SQL', () => {
  it.each(Object.keys(DATASETS))(
    '%s filters every table it joins by the tenant, in aggregate and list mode',
    (key) => {
      const dataset = DATASETS[key];
      const aggregate = compiled(
        plan({ dataset: key, measures: [Object.keys(dataset.measures)[0]], groupBy: [] }),
      );
      const list = compiled(plan({ dataset: key, mode: 'list', measures: [], groupBy: [] }));

      for (const { text, values } of [aggregate, list]) {
        // Every table alias in FROM/JOIN has a `<alias>.tenant_id = $n` beside it.
        const aliases = [...text.matchAll(/(?:FROM|JOIN)\s+\w+\s+(\w+)/g)].map((m) => m[1]);
        expect(aliases.length).toBeGreaterThan(0);
        for (const alias of aliases) expect(text).toMatch(new RegExp(`${alias}\\.tenant_id = \\$\\d+::uuid`));

        // …and the tenant is a bound value, never spliced into the text.
        expect(values.filter((v) => v === TENANT)).toHaveLength(aliases.length);
        expect(text).not.toContain(TENANT);
      }
    },
  );

  it('refuses to compile without a tenant', () => {
    expect(() => compilePlan(plan(), '')).toThrow(/needs a tenant/);
  });

  it('never puts a value from the plan into the SQL text', () => {
    const hostile = "x') OR 1=1; DROP TABLE tenants; --";
    const { text, values } = compiled(
      plan({ filters: [{ field: 'agent', values: [hostile] }], from: '2026-10-01', to: '2026-10-31' }),
    );

    expect(text).not.toContain('DROP TABLE');
    expect(text).not.toContain('2026-10-01');
    expect(values).toContain(hostile.toLowerCase());
    expect(values).toContain('2026-10-01');
    expect(values).toContain('2026-10-31');
  });
});

describe('validating a plan', () => {
  it('accepts a plan in the documented shape and fills in defaults', () => {
    const valid = plan();
    expect(valid.limit).toBe(200);
    expect(valid.filters).toEqual([]);
  });

  it('normalises enum filter values, so "whatsapp" means WHATSAPP', () => {
    const valid = plan({ filters: [{ field: 'channel', values: ['whatsapp', 'Email'] }] });
    expect(valid.filters[0].values).toEqual(['WHATSAPP', 'EMAIL']);
  });

  it('explains every problem as an instruction the model can follow on its second attempt', () => {
    try {
      plan({ measures: ['revenue'], groupBy: ['country'] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PlanError);
      expect(error.problems.join(' ')).toMatch(
        /`revenue` is not a measure of conversations; use one of: conversations/,
      );
      expect(error.problems.join(' ')).toMatch(/`country` cannot be grouped by/);
    }
  });

  it.each([
    ['an unknown dataset', { dataset: 'invoices' }],
    ['an aggregate without a measure', { measures: [] }],
    ['two time buckets at once', { groupBy: ['day', 'month'] }],
    ['a filter on a time bucket that is not a date', { filters: [{ field: 'month', values: ['October'] }] }],
    ['a filter value outside the enum', { filters: [{ field: 'channel', values: ['TELEGRAM'] }] }],
    ['from after to', { from: '2026-11-01', to: '2026-10-01' }],
    ['sorting by a column not in the result', { sort: { by: 'messages', direction: 'desc' } }],
    ['a limit above the ceiling', { limit: MAX_REPORT_ROWS + 1 }],
    ['a field the schema does not have', { sql: 'SELECT 1' }],
  ])('rejects %s', (_, overrides) => {
    expect(() => plan(overrides)).toThrow(PlanError);
  });
});

describe('compiling a plan', () => {
  it('orders a time series by time and a ranking by the measure', () => {
    expect(compiled(plan({ groupBy: ['month'] })).text).toMatch(/ORDER BY "month" ASC/);
    expect(compiled(plan()).text).toMatch(/ORDER BY "conversations" DESC/);
  });

  it('makes "to" inclusive of the whole day', () => {
    expect(compiled(plan({ to: '2026-10-31' })).text).toMatch(/c\.started_at < \(\$\d+::date \+ 1\)/);
  });

  it('describes the columns it will return, with the measures marked additive or not', () => {
    const { columns } = compiled(plan({ measures: ['conversations', 'avg_rating'] }));
    expect(columns).toEqual([
      { key: 'channel', label: 'Channel', type: 'category', additive: false },
      { key: 'conversations', label: 'Conversations', type: 'integer', additive: true },
      { key: 'avg_rating', label: 'Average rating', type: 'decimal', additive: false },
    ]);
  });

  it('asks for one row past the limit when probing, so truncation can be reported', () => {
    const { sql, limit } = compilePlan(plan({ limit: 10 }), TENANT, { probe: true });
    expect(limit).toBe(10);
    expect(sql.values.at(-1)).toBe(11);
  });

  it('never offers what a conversation cost the platform', () => {
    expect(JSON.stringify(DATASETS)).not.toMatch(/cost_minor/);
    expect(describeCatalog()).not.toMatch(/cost/i);
  });
});

// =============================================================================

describe('chart, figures and summary', () => {
  const channels = buildTable(
    [
      { key: 'channel', label: 'Channel', type: 'category' },
      { key: 'conversations', label: 'Conversations', type: 'integer', additive: true },
    ],
    [
      { channel: 'WEB_WIDGET', conversations: 40n },
      { channel: 'WHATSAPP', conversations: '22' },
      { channel: 'EMAIL', conversations: 3 },
    ],
  );

  it('normalises BigInt and numeric strings from the database into numbers', () => {
    expect(channels.rows.map((r) => r.conversations)).toEqual([40, 22, 3]);
  });

  it('charts one label column against numbers, as bars — and a date axis as a line', () => {
    expect(chooseChart(channels)).toEqual({
      type: 'bar',
      labelKey: 'channel',
      seriesKeys: ['conversations'],
    });

    const monthly = buildTable(
      [
        { key: 'month', label: 'Month', type: 'month' },
        { key: 'n', label: 'N', type: 'integer', additive: true },
      ],
      [
        { month: '2026-09', n: 1 },
        { month: '2026-10', n: 2 },
      ],
    );
    expect(chooseChart(monthly).type).toBe('line');
    expect(chooseChart(monthly, { preference: 'none' })).toBeNull();
  });

  it('does not chart a listing, a single row, or an id column', () => {
    const listing = buildTable(
      [
        { key: 'name', label: 'Name', type: 'text' },
        { key: 'status', label: 'Status', type: 'category' },
        { key: 'n', label: 'N', type: 'integer' },
      ],
      [
        { name: 'a', status: 'x', n: 1 },
        { name: 'b', status: 'y', n: 2 },
      ],
    );
    expect(chooseChart(listing)).toBeNull();
    expect(chooseChart(buildTable(channels.columns, channels.rows.slice(0, 1)))).toBeNull();

    const ids = buildTable(
      [
        { key: 'name', label: 'Name', type: 'text' },
        { key: 'customer_id', label: 'Customer id', type: 'integer' },
      ],
      [
        { name: 'a', customer_id: 1 },
        { name: 'b', customer_id: 2 },
      ],
    );
    expect(chooseChart(ids)).toBeNull();
  });

  it('computes key figures, and only totals what can be added up', () => {
    const figures = keyFigures(channels, chooseChart(channels));
    expect(figures).toEqual([
      { label: 'Rows', value: '3', note: undefined },
      { label: 'Total conversations', value: '65' },
      { label: 'Highest conversations', value: '40', note: 'WEB_WIDGET' },
      { label: 'Lowest conversations', value: '3', note: 'EMAIL' },
    ]);

    const averages = buildTable(
      [
        { key: 'channel', label: 'Channel', type: 'category' },
        { key: 'avg', label: 'Average rating', type: 'decimal', additive: false },
      ],
      [
        { channel: 'a', avg: 4.5 },
        { channel: 'b', avg: 3 },
      ],
    );
    expect(keyFigures(averages, chooseChart(averages)).map((f) => f.label)).not.toContain(
      'Total average rating',
    );
  });

  it('accepts a summary that quotes the data, and rejects one that invents a number', () => {
    const figures = keyFigures(channels, chooseChart(channels));

    expect(
      checkSummary('WEB_WIDGET led with 40 conversations of 65; EMAIL had 3.', channels, figures).ok,
    ).toBe(true);

    const invented = checkSummary('WhatsApp grew 35% to 22, and EMAIL fell to 17.', channels, figures);
    expect(invented.ok).toBe(false);
    expect(invented.unknown).toEqual(['35%', '17']);
  });

  it('writes a plain summary that says only what the table says', () => {
    const figures = keyFigures(channels, chooseChart(channels));
    expect(plainSummary(channels, figures)).toBe(
      'The query returned 3 rows. Total conversations across them is 65. ' +
        'Highest conversations is 40 (WEB_WIDGET); the lowest is 3 (EMAIL).',
    );
  });

  it('infers column types from a customer’s rows rather than their names', () => {
    const columns = inferColumns(
      ['customer_name', 'total', 'placed_on', 'zip'],
      [
        { customer_name: 'Alex', total: '120.50', placed_on: new Date('2026-10-01T00:00:00Z'), zip: '00501' },
        { customer_name: 'Sam', total: '89.00', placed_on: new Date('2026-10-02T00:00:00Z'), zip: '10001' },
      ],
    );

    expect(columns.map((c) => [c.key, c.label, c.type])).toEqual([
      ['customer_name', 'Customer name', 'text'],
      ['total', 'Total', 'decimal'],
      ['placed_on', 'Placed on', 'date'],
      // A leading zero is a code, not a number.
      ['zip', 'Zip', 'text'],
    ]);
  });
});

describe('reading the model’s reply', () => {
  it('finds the JSON inside a fence or a sentence', () => {
    expect(parseJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJson('Here is the plan: {"a":{"b":2}} — done')).toEqual({ a: { b: 2 } });
    expect(() => parseJson('no json here')).toThrow(SyntaxError);
  });
});

describe('repairing what models get wrong before validating', () => {
  it('moves a date range written as a filter to from/to', () => {
    const valid = plan({
      filters: [
        { field: 'started_at', values: ['2026-10-31', '2026-10-01'] },
        { field: 'channel', values: ['EMAIL'] },
      ],
    });
    expect(valid).toMatchObject({ from: '2026-10-01', to: '2026-10-31' });
    expect(valid.filters).toEqual([{ field: 'channel', values: ['EMAIL'] }]);

    expect(plan({ filters: [{ from: '2026-09-01', to: '2026-09-30' }] })).toMatchObject({
      from: '2026-09-01',
      to: '2026-09-30',
      filters: [],
    });
  });

  it('keeps an explicit from/to over one found in the filters', () => {
    const valid = plan({
      from: '2026-01-01',
      filters: [{ field: 'date', values: ['2026-10-01', '2026-10-31'] }],
    });
    expect(valid).toMatchObject({ from: '2026-01-01', to: '2026-10-31' });
  });

  it('maps a near-miss list sort onto the one column it can mean, and nothing looser', () => {
    expect(
      plan({ mode: 'list', measures: [], groupBy: [], sort: { by: 'avg_rating', direction: 'asc' } }).sort.by,
    ).toBe('rating');
    // `xyz` matches nothing; it is left for validation to reject and explain.
    expect(() =>
      plan({ mode: 'list', measures: [], groupBy: [], sort: { by: 'xyz', direction: 'asc' } }),
    ).toThrow(/`xyz` is not a column of this result/);
  });
});

describe('relative dates are computed, not left to the model', () => {
  it('works out the named ranges for a date', async () => {
    const { referenceRanges } = await import('../../src/services/report-planner.service.js');
    const { named, today } = referenceRanges(new Date('2026-11-15T18:00:00Z')); // a Sunday

    expect(today).toBe('2026-11-15');
    expect(named['this quarter']).toEqual(['2026-10-01', '2026-11-15']);
    expect(named['last quarter']).toEqual(['2026-07-01', '2026-09-30']);
    expect(named['last month']).toEqual(['2026-10-01', '2026-10-31']);
    expect(named['this week']).toEqual(['2026-11-09', '2026-11-15']);
    expect(named['last week']).toEqual(['2026-11-02', '2026-11-08']);
    expect(named['last year']).toEqual(['2025-01-01', '2025-12-31']);
  });

  it('crosses a year boundary in January', async () => {
    const { referenceRanges } = await import('../../src/services/report-planner.service.js');
    const { named } = referenceRanges(new Date('2027-01-10T00:00:00Z'));

    expect(named['last month']).toEqual(['2026-12-01', '2026-12-31']);
    expect(named['last quarter']).toEqual(['2026-10-01', '2026-12-31']);
  });
});
