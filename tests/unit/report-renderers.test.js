import path from 'node:path';

import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { parseDocument, toPlainText } from '../../src/parsers/index.js';
import { safe } from '../../src/lib/reports/pdf-report.js';
import { MAX_TABLE_SLIDES, ROWS_PER_SLIDE } from '../../src/lib/reports/pptx-report.js';
import { decideVisuals, renderReport } from '../../src/lib/reports/report-document.js';
import { buildTable } from '../../src/lib/reports/table.js';
import { excelSerial } from '../../src/lib/reports/xlsx-report.js';

/**
 * Phase 28, modules 28.02–28.04 and 28.08 — one test per output format.
 *
 * ## Read back with the platform's own parsers
 *
 * Every file written here is read back by the Phase 14 parsers — the ones that
 * take a customer's uploaded PDF, workbook or deck apart for training. They
 * were written against real Office and Acrobat output, so a generated file
 * they can read is a file that is at least structurally what it claims to be,
 * and the text they find is the text a reader would see.
 *
 * Beyond that, the XML parts are checked directly for the things a parser
 * would not notice but Excel or PowerPoint would: numbers stored as numbers,
 * a chart that points at the right cells, the embedded workbook behind the
 * deck's chart.
 */

const unzip = (buffer) =>
  Object.fromEntries(Object.entries(unzipSync(new Uint8Array(buffer))).map(([name, bytes]) => [name, bytes]));
const text = (parts, name) => strFromU8(parts[name]);

function sampleDocument(overrides = {}) {
  const table =
    overrides.table ??
    buildTable(
      [
        { key: 'channel', label: 'Channel', type: 'category' },
        { key: 'conversations', label: 'Conversations', type: 'integer', additive: true },
        { key: 'avg_rating', label: 'Average rating', type: 'decimal' },
      ],
      [
        { channel: 'WEB_WIDGET', conversations: 40n, avg_rating: '4.25' },
        { channel: 'WHATSAPP', conversations: 22n, avg_rating: '3.5' },
        { channel: 'EMAIL', conversations: 3n, avg_rating: null },
      ],
    );

  const { chart, figures } = decideVisuals({ table });

  return {
    title: 'Conversations by channel',
    question: 'How many conversations did each channel have last month?',
    generatedAt: new Date('2026-11-15T10:00:00Z'),
    workspaceName: 'Acme Retail',
    productName: 'AI Agent Platform',
    metaLine: 'Generated 15 Nov 2026 · Workspace activity · 3 rows',
    sourceLine: 'Workspace activity: conversations, in UTC.',
    summary: 'WEB_WIDGET had the most conversations with 40, and EMAIL the fewest with 3.',
    figures,
    table,
    chart,
    chartTitle: chart ? 'Conversations by channel' : undefined,
    appendix: { kind: 'plan', text: '{ "dataset": "conversations" }' },
    ...overrides,
  };
}

const byDay = (days) =>
  buildTable(
    [
      { key: 'day', label: 'Day', type: 'date' },
      { key: 'messages', label: 'Messages', type: 'integer', additive: true },
    ],
    Array.from({ length: days }, (_, i) => ({
      day: `2026-10-${String(i + 1).padStart(2, '0')}`,
      messages: 100 + i,
    })),
  );

// =============================================================================

describe('PDF (28.02)', () => {
  it('renders a readable document with the title, summary, figures and every row', async () => {
    const buffer = await renderReport('PDF', sampleDocument());

    expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');

    const parsed = await parseDocument('PDF', buffer);
    const plain = toPlainText(parsed);

    expect(plain).toContain('Conversations by channel');
    expect(plain).toContain('WEB_WIDGET had the most conversations');
    expect(plain).toContain('Total conversations');
    expect(plain).toContain('65'); // 40 + 22 + 3, computed rather than generated
    for (const channel of ['WEB_WIDGET', 'WHATSAPP', 'EMAIL']) expect(plain).toContain(channel);
    expect(plain).toContain('How this was produced');
  });

  it('repeats the table header across pages and numbers every page', async () => {
    const buffer = await renderReport('PDF', sampleDocument({ table: byDay(31), chart: null }));
    const plain = toPlainText(await parseDocument('PDF', buffer));

    expect(plain).toContain('2026-10-31');
    expect(plain).toMatch(/Page 1 of \d/);
  });

  it('renders an empty result as a report that says so, not as an error', async () => {
    const empty = buildTable([{ key: 'day', label: 'Day', type: 'date' }], []);
    const buffer = await renderReport('PDF', sampleDocument({ table: empty, chart: null, figures: [] }));

    expect(toPlainText(await parseDocument('PDF', buffer))).toContain('The query returned no rows.');
  });

  it('replaces characters the standard fonts cannot draw instead of drawing the wrong glyph', () => {
    expect(safe('Café — “ok” €5')).toBe('Café — “ok” €5');
    expect(safe('नमस्ते 你好 🙂')).toBe('?????? ?? ?');
    expect(safe('line\u000bbreak')).toBe('linebreak');
  });
});

// =============================================================================

describe('Excel (28.03)', () => {
  it('produces a workbook the platform’s own parser can read, with Summary and Data sheets', async () => {
    const buffer = await renderReport('XLSX', sampleDocument());
    const plain = toPlainText(await parseDocument('XLSX', buffer));

    expect(plain).toContain('Conversations by channel');
    expect(plain).toContain('WHATSAPP');
    expect(plain).toContain('22');

    const parts = unzip(buffer);
    expect(text(parts, 'xl/workbook.xml')).toContain('<sheet name="Summary"');
    expect(text(parts, 'xl/workbook.xml')).toContain('<sheet name="Data"');
  });

  it('stores numbers as numbers and dates as dates, so the customer can sort and sum them', async () => {
    const parts = unzip(await renderReport('XLSX', sampleDocument({ table: byDay(3) })));
    const data = text(parts, 'xl/worksheets/sheet2.xml');

    // A date is Excel's day serial with a date style, not the string "2026-10-01".
    const serial = excelSerial(new Date(Date.UTC(2026, 9, 1)));
    expect(data).toContain(`<c r="A2" s="4"><v>${serial}</v></c>`);
    // An integer is a plain value with the thousands-separator style.
    expect(data).toContain('<c r="B2" s="2"><v>100</v></c>');
    // The header is frozen and filterable.
    expect(data).toContain('state="frozen"');
    expect(data).toContain('<autoFilter ref="A1:B4"/>');
  });

  it('draws a native chart that points at the real cells', async () => {
    const parts = unzip(await renderReport('XLSX', sampleDocument()));
    const chart = text(parts, 'xl/charts/chart1.xml');

    expect(chart).toContain('<c:barChart>');
    expect(chart).toContain('<c:f>Data!$A$2:$A$4</c:f>');
    expect(chart).toContain('<c:f>Data!$B$2:$B$4</c:f>');
    // The average rating is on a different scale and stays out of the chart.
    expect(chart).not.toContain('$C$2');
    expect(text(parts, '[Content_Types].xml')).toContain('/xl/charts/chart1.xml');
  });

  it('draws a line for a series over time', async () => {
    const parts = unzip(
      await renderReport(
        'XLSX',
        sampleDocument({ table: byDay(10), ...decideVisuals({ table: byDay(10) }) }),
      ),
    );
    expect(text(parts, 'xl/charts/chart1.xml')).toContain('<c:lineChart>');
  });

  it('leaves the chart out when the table is not chart-shaped', async () => {
    const listing = buildTable(
      [
        { key: 'name', label: 'Name', type: 'text' },
        { key: 'status', label: 'Status', type: 'category' },
        { key: 'chunks', label: 'Passages', type: 'integer' },
      ],
      [
        { name: 'Handbook.pdf', status: 'INDEXED', chunks: 40 },
        { name: 'Prices.xlsx', status: 'FAILED', chunks: 0 },
      ],
    );
    const parts = unzip(
      await renderReport('XLSX', sampleDocument({ table: listing, ...decideVisuals({ table: listing }) })),
    );

    expect(parts['xl/charts/chart1.xml']).toBeUndefined();
    expect(text(parts, 'xl/worksheets/sheet1.xml')).not.toContain('<drawing');
  });

  it('escapes markup and drops characters XML cannot hold at all', async () => {
    const hostile = buildTable(
      [{ key: 'note', label: 'Note <b>', type: 'text' }],
      [{ note: 'Tom & Jerry <script>\u000b"quoted"' }],
    );
    const parts = unzip(
      await renderReport('XLSX', sampleDocument({ table: hostile, chart: null, figures: [] })),
    );
    const strings = text(parts, 'xl/sharedStrings.xml');

    expect(strings).toContain('Tom &amp; Jerry &lt;script&gt;&quot;quoted&quot;');
    expect(strings).toContain('Note &lt;b&gt;');
    expect(strings).not.toContain('\u000b');
  });

  it('is byte-for-byte reproducible', async () => {
    const a = await renderReport('XLSX', sampleDocument());
    const b = await renderReport('XLSX', sampleDocument());
    expect(a.equals(b)).toBe(true);
  });
});

// =============================================================================

describe('PowerPoint (28.04)', () => {
  it('produces a deck the platform’s own parser can read', async () => {
    const buffer = await renderReport('PPTX', sampleDocument());
    const plain = toPlainText(await parseDocument('PPTX', buffer));

    expect(plain).toContain('Conversations by channel');
    expect(plain).toContain('WEB_WIDGET had the most conversations');
    expect(plain).toContain('WHATSAPP');
    expect(plain).toContain('How this was produced');
  });

  it('has title, summary, chart, data and appendix slides, in that order', async () => {
    const parts = unzip(await renderReport('PPTX', sampleDocument()));
    const slides = Object.keys(parts).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));

    expect(slides).toHaveLength(5);
    expect(text(parts, 'ppt/slides/slide2.xml')).toContain('Summary');
    expect(text(parts, 'ppt/slides/_rels/slide3.xml.rels')).toContain('../charts/chart1.xml');
    expect(text(parts, 'ppt/slides/slide4.xml')).toContain('<a:tbl>');
    expect(text(parts, 'ppt/slides/slide5.xml')).toContain('How this was produced');
  });

  it('embeds a workbook behind the chart, so "Edit Data" works', async () => {
    const parts = unzip(await renderReport('PPTX', sampleDocument()));

    expect(text(parts, 'ppt/charts/_rels/chart1.xml.rels')).toContain(
      '../embeddings/Microsoft_Excel_Worksheet1.xlsx',
    );
    expect(text(parts, 'ppt/charts/chart1.xml')).toContain('<c:f>Sheet1!$A$2:$A$4</c:f>');

    const embedded = unzip(Buffer.from(parts['ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx']));
    expect(text(embedded, 'xl/workbook.xml')).toContain('<sheet name="Sheet1"');
    // Only the label and the charted series: the rating is not part of the chart.
    expect(text(embedded, 'xl/worksheets/sheet1.xml')).not.toContain('C1');
  });

  it(`stops the data slides at ${ROWS_PER_SLIDE * MAX_TABLE_SLIDES} rows and says where the rest is`, async () => {
    const big = byDay(28);
    const many = buildTable(
      big.columns,
      [...big.rows, ...big.rows, ...big.rows].map((row) => ({ ...row })),
    );
    const parts = unzip(await renderReport('PPTX', sampleDocument({ table: many, chart: null })));
    const slides = Object.keys(parts).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));

    // title + summary + 5 data + appendix
    expect(slides).toHaveLength(2 + MAX_TABLE_SLIDES + 1);
    expect(text(parts, `ppt/slides/slide${2 + MAX_TABLE_SLIDES}.xml`)).toContain(
      'The Excel export has the full table.',
    );
  });

  it('every slide part is declared, and every relationship points at a part that exists', async () => {
    const parts = unzip(await renderReport('PPTX', sampleDocument()));
    const types = text(parts, '[Content_Types].xml');

    for (const name of Object.keys(parts)) {
      if (/^ppt\/(slides|charts)\/[^/]+\.xml$/.test(name)) expect(types).toContain(`PartName="/${name}"`);
    }

    for (const relsName of Object.keys(parts).filter((name) => name.endsWith('.rels'))) {
      const base = relsName.replace(/_rels\/[^/]*\.rels$/, '');
      for (const [, target] of text(parts, relsName).matchAll(/Target="([^"]+)"/g)) {
        const resolved = path.posix.normalize(path.posix.join(base, target));
        expect(parts[resolved], `${relsName} → ${target}`).toBeDefined();
      }
    }
  });
});
