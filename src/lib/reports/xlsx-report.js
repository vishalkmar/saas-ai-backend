import { chartXml } from './chart-xml.js';
import { formatValue } from './table.js';
import {
  appPropsXml,
  columnLetter,
  contentTypesXml,
  corePropsXml,
  escapeXml,
  NS,
  REL,
  relsXml,
  XML_HEADER,
  zipParts,
} from './xml.js';

/**
 * Excel report generation (module 28.03).
 *
 * Two sheets:
 *
 * - **Summary** — title, question, the written summary, the key figures and a
 *   native chart.
 * - **Data** — every row, typed. Numbers are numbers and dates are dates, so
 *   the customer can sort, filter and pivot without first converting text
 *   back into values. The header row is frozen and filterable.
 *
 * Strings go through a shared-strings table rather than inline, because a
 * handful of older readers (and some BI import tools) do not understand inline
 * strings at all.
 */

const MIME = {
  sheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
  workbook: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  styles: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
  sharedStrings: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml',
  drawing: 'application/vnd.openxmlformats-officedocument.drawing+xml',
  chart: 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
  app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
};

/** Style indexes into `cellXfs` below. */
const S = {
  plain: 0,
  header: 1,
  integer: 2,
  decimal: 3,
  date: 4,
  datetime: 5,
  title: 6,
  muted: 7,
  bold: 8,
  wrap: 9,
  month: 10,
};

/** Excel's hard ceiling on one cell. */
const MAX_CELL_CHARS = 32_767;

const STYLES_XML =
  `${XML_HEADER}<styleSheet xmlns="${NS.main}">` +
  '<numFmts count="5">' +
  '<numFmt numFmtId="164" formatCode="#,##0"/>' +
  '<numFmt numFmtId="165" formatCode="#,##0.00"/>' +
  '<numFmt numFmtId="166" formatCode="yyyy-mm-dd"/>' +
  '<numFmt numFmtId="167" formatCode="yyyy-mm-dd hh:mm"/>' +
  '<numFmt numFmtId="168" formatCode="mmm yyyy"/>' +
  '</numFmts>' +
  '<fonts count="5">' +
  '<font><sz val="11"/><color rgb="FF1F2430"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FF1F2430"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="16"/><color rgb="FF1F2430"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><i/><sz val="10"/><color rgb="FF6B7280"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>' +
  '</fonts>' +
  '<fills count="3">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FF1F2430"/><bgColor indexed="64"/></patternFill></fill>' +
  '</fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="11">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="4" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>' +
  '<xf numFmtId="168" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

/**
 * @param {import('./report-document.js').ReportDocument} report
 * @param {object} [options]
 * @param {boolean} [options.dataOnly]  one sheet, `Sheet1`, holding the table and nothing
 *   else — the workbook PowerPoint embeds behind a chart
 * @returns {Buffer}
 */
export function renderXlsxReport(report, { dataOnly = false } = {}) {
  if (dataOnly) return renderDataOnly(report);

  const strings = new SharedStrings();
  const { table, chart } = report;

  const dataSheet = buildDataSheet(table, strings);
  const summary = buildSummarySheet(report, strings);

  const parts = {
    '_rels/.rels': relsXml([
      { id: 'rId1', type: REL.officeDocument, target: 'xl/workbook.xml' },
      { id: 'rId2', type: REL.core, target: 'docProps/core.xml' },
      { id: 'rId3', type: REL.extended, target: 'docProps/app.xml' },
    ]),
    'docProps/core.xml': corePropsXml({
      title: report.title,
      creator: report.workspaceName,
      created: report.generatedAt,
    }),
    'docProps/app.xml': appPropsXml(report.productName),
    'xl/workbook.xml':
      `${XML_HEADER}<workbook xmlns="${NS.main}" xmlns:r="${NS.r}">` +
      `<bookViews><workbookView activeTab="0"/></bookViews>` +
      `<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Data" sheetId="2" r:id="rId2"/></sheets>${
        dataSheet.filterRef
          ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="1" hidden="1">Data!${absolute(dataSheet.filterRef)}</definedName></definedNames>`
          : ''
      }</workbook>`,
    'xl/_rels/workbook.xml.rels': relsXml([
      { id: 'rId1', type: REL.worksheet, target: 'worksheets/sheet1.xml' },
      { id: 'rId2', type: REL.worksheet, target: 'worksheets/sheet2.xml' },
      { id: 'rId3', type: REL.styles, target: 'styles.xml' },
      { id: 'rId4', type: REL.sharedStrings, target: 'sharedStrings.xml' },
    ]),
    'xl/styles.xml': STYLES_XML,
    'xl/worksheets/sheet1.xml': summary.xml,
    'xl/worksheets/sheet2.xml': dataSheet.xml,
  };

  const overrides = {
    '/xl/workbook.xml': MIME.workbook,
    '/xl/worksheets/sheet1.xml': MIME.sheet,
    '/xl/worksheets/sheet2.xml': MIME.sheet,
    '/xl/styles.xml': MIME.styles,
    '/xl/sharedStrings.xml': MIME.sharedStrings,
    '/docProps/core.xml': MIME.core,
    '/docProps/app.xml': MIME.app,
  };

  if (chart) {
    parts['xl/worksheets/_rels/sheet1.xml.rels'] = relsXml([
      { id: 'rId1', type: REL.drawing, target: '../drawings/drawing1.xml' },
    ]);
    parts['xl/drawings/drawing1.xml'] = drawingXml(summary.chartAnchor);
    parts['xl/drawings/_rels/drawing1.xml.rels'] = relsXml([
      { id: 'rId1', type: REL.chart, target: '../charts/chart1.xml' },
    ]);
    parts['xl/charts/chart1.xml'] = chartXml(chartParams(report, 'Data'));

    overrides['/xl/drawings/drawing1.xml'] = MIME.drawing;
    overrides['/xl/charts/chart1.xml'] = MIME.chart;
  }

  // Written last: every string has to have been seen first.
  parts['xl/sharedStrings.xml'] = strings.xml();
  parts['[Content_Types].xml'] = contentTypesXml(
    { rels: 'application/vnd.openxmlformats-package.relationships+xml', xml: 'application/xml' },
    overrides,
  );

  return zipParts(parts);
}

/** See `dataOnly` above. */
function renderDataOnly(report) {
  const strings = new SharedStrings();
  const dataSheet = buildDataSheet(report.table, strings);

  return zipParts({
    '_rels/.rels': relsXml([{ id: 'rId1', type: REL.officeDocument, target: 'xl/workbook.xml' }]),
    'xl/workbook.xml':
      `${XML_HEADER}<workbook xmlns="${NS.main}" xmlns:r="${NS.r}">` +
      '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relsXml([
      { id: 'rId1', type: REL.worksheet, target: 'worksheets/sheet1.xml' },
      { id: 'rId2', type: REL.styles, target: 'styles.xml' },
      { id: 'rId3', type: REL.sharedStrings, target: 'sharedStrings.xml' },
    ]),
    'xl/styles.xml': STYLES_XML,
    'xl/worksheets/sheet1.xml': dataSheet.xml,
    'xl/sharedStrings.xml': strings.xml(),
    '[Content_Types].xml': contentTypesXml(
      { rels: 'application/vnd.openxmlformats-package.relationships+xml', xml: 'application/xml' },
      {
        '/xl/workbook.xml': MIME.workbook,
        '/xl/worksheets/sheet1.xml': MIME.sheet,
        '/xl/styles.xml': MIME.styles,
        '/xl/sharedStrings.xml': MIME.sharedStrings,
      },
    ),
  });
}

/**
 * The chart's references, against whichever sheet holds the data.
 *
 * Shared with the PowerPoint writer, which embeds a workbook laid out the same
 * way: label column first, then one column per series, header on row 1.
 */
export function chartParams(report, sheet, { columnOf } = {}) {
  const { table, chart } = report;
  const indexOf = columnOf ?? ((key) => table.columns.findIndex((c) => c.key === key));
  const labelColumn = table.columns.find((c) => c.key === chart.labelKey);
  const last = table.rows.length + 1;

  const labelLetter = columnLetter(indexOf(chart.labelKey));

  return {
    type: chart.type,
    title: report.chartTitle ?? report.title,
    sheet,
    categories: table.rows.map((row) => formatValue(row[chart.labelKey], labelColumn.type)),
    categoryRange: `$${labelLetter}$2:$${labelLetter}$${last}`,
    series: chart.seriesKeys.map((key) => {
      const column = table.columns.find((c) => c.key === key);
      const letter = columnLetter(indexOf(key));
      return {
        name: column.label,
        nameRef: `$${letter}$1`,
        values: table.rows.map((row) => (typeof row[key] === 'number' ? row[key] : null)),
        range: `$${letter}$2:$${letter}$${last}`,
      };
    }),
  };
}

// =============================================================================

function buildDataSheet(table, strings) {
  const columns = table.columns;
  const lastColumn = columnLetter(Math.max(columns.length - 1, 0));
  const lastRow = table.rows.length + 1;

  const header = `<row r="1">${columns
    .map((c, i) => stringCell(`${columnLetter(i)}1`, c.label, S.header, strings))
    .join('')}</row>`;

  const body = table.rows
    .map((row, r) => {
      const rowNumber = r + 2;
      const cells = columns
        .map((column, i) =>
          valueCell(`${columnLetter(i)}${rowNumber}`, row[column.key], column.type, strings),
        )
        .join('');
      return `<row r="${rowNumber}">${cells}</row>`;
    })
    .join('');

  const widths = columns
    .map((column, i) => {
      const sample = table.rows.slice(0, 200).map((row) => formatValue(row[column.key], column.type).length);
      const width = Math.min(60, Math.max(8, column.label.length + 2, ...sample.map((n) => n + 2)));
      return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
    })
    .join('');

  const filterRef = columns.length > 0 ? `A1:${lastColumn}${lastRow}` : null;

  const xml =
    `${XML_HEADER}<worksheet xmlns="${NS.main}" xmlns:r="${NS.r}">` +
    `<dimension ref="A1:${lastColumn}${lastRow}"/>` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>${
      widths ? `<cols>${widths}</cols>` : ''
    }<sheetData>${header}${body}</sheetData>${
      filterRef ? `<autoFilter ref="${filterRef}"/>` : ''
    }<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `</worksheet>`;

  return { xml, filterRef };
}

function buildSummarySheet(report, strings) {
  const rows = [];
  const merges = [];
  let r = 1;

  const put = (cells, { height } = {}) => {
    rows.push(`<row r="${r}"${height ? ` ht="${height}" customHeight="1"` : ''}>${cells}</row>`);
    r += 1;
  };

  put(stringCell('A1', report.title, S.title, strings), { height: 24 });
  put(stringCell(`A${r}`, `Question: ${report.question}`, S.muted, strings));
  put(stringCell(`A${r}`, report.metaLine, S.muted, strings));
  r += 1;

  put(stringCell(`A${r}`, 'Summary', S.bold, strings));
  merges.push(`A${r}:H${r}`);
  put(stringCell(`A${r}`, report.summary, S.wrap, strings), { height: textHeight(report.summary, 120) });
  r += 1;

  put(stringCell(`A${r}`, 'Key figures', S.bold, strings));
  for (const figure of report.figures) {
    put(
      stringCell(`A${r}`, figure.label, S.plain, strings) +
        stringCell(`B${r}`, figure.value, S.bold, strings) +
        (figure.note ? stringCell(`C${r}`, figure.note, S.muted, strings) : ''),
    );
  }
  r += 1;

  let chartAnchor = null;
  if (report.chart) {
    // Zero-based in DrawingML, one-based everywhere else in the file.
    chartAnchor = { fromRow: r - 1, toRow: r - 1 + 18, fromCol: 0, toCol: 8 };
    r += 19;
  }

  put(stringCell(`A${r}`, 'How this was produced', S.bold, strings));
  put(stringCell(`A${r}`, report.sourceLine, S.muted, strings));
  merges.push(`A${r}:H${r}`);
  put(stringCell(`A${r}`, report.appendix.text, S.wrap, strings), {
    height: textHeight(report.appendix.text, 120),
  });

  const xml =
    `${XML_HEADER}<worksheet xmlns="${NS.main}" xmlns:r="${NS.r}">` +
    `<sheetViews><sheetView workbookViewId="0" showGridLines="0" tabSelected="1"/></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>` +
    `<cols><col min="1" max="1" width="30" customWidth="1"/><col min="2" max="2" width="20" customWidth="1"/>` +
    `<col min="3" max="3" width="24" customWidth="1"/><col min="4" max="8" width="14" customWidth="1"/></cols>` +
    `<sheetData>${rows.join('')}</sheetData>${
      merges.length > 0
        ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
        : ''
    }<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>${
      chartAnchor ? '<drawing r:id="rId1"/>' : ''
    }</worksheet>`;

  return { xml, chartAnchor };
}

function drawingXml(anchor) {
  const point = (col, row) =>
    `<xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;

  return (
    `${XML_HEADER}<xdr:wsDr xmlns:xdr="${NS.xdr}" xmlns:a="${NS.a}">` +
    '<xdr:twoCellAnchor editAs="oneCell">' +
    `<xdr:from>${point(anchor.fromCol, anchor.fromRow)}</xdr:from>` +
    `<xdr:to>${point(anchor.toCol, anchor.toRow)}</xdr:to>` +
    '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>' +
    '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
    `<c:chart xmlns:c="${NS.c}" xmlns:r="${NS.r}" r:id="rId1"/>` +
    '</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>'
  );
}

// =============================================================================
//  Cells
// =============================================================================

class SharedStrings {
  constructor() {
    this.index = new Map();
    this.list = [];
    this.count = 0;
  }

  add(text) {
    const value = String(text ?? '').slice(0, MAX_CELL_CHARS);
    this.count += 1;
    if (!this.index.has(value)) {
      this.index.set(value, this.list.length);
      this.list.push(value);
    }
    return this.index.get(value);
  }

  xml() {
    const items = this.list
      .map((s) => `<si><t${/^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : ''}>${escapeXml(s)}</t></si>`)
      .join('');
    return `${XML_HEADER}<sst xmlns="${NS.main}" count="${this.count}" uniqueCount="${this.list.length}">${items}</sst>`;
  }
}

function stringCell(ref, text, style, strings) {
  const index = strings.add(text);
  return `<c r="${ref}"${style ? ` s="${style}"` : ''} t="s"><v>${index}</v></c>`;
}

function numberCell(ref, value, style) {
  return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
}

function valueCell(ref, value, type, strings) {
  if (value === null || value === undefined || value === '') return '';

  switch (type) {
    case 'integer':
      return numberCell(ref, value, S.integer);
    case 'decimal':
      return numberCell(ref, value, S.decimal);
    case 'date':
    case 'datetime': {
      const date = value instanceof Date ? value : new Date(String(value));
      if (Number.isNaN(date.getTime())) return stringCell(ref, value, S.plain, strings);
      return numberCell(ref, excelSerial(date), type === 'date' ? S.date : S.datetime);
    }
    case 'month': {
      const match = /^(\d{4})-(\d{2})/.exec(String(value));
      if (!match) return stringCell(ref, value, S.plain, strings);
      return numberCell(
        ref,
        excelSerial(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1))),
        S.month,
      );
    }
    default:
      return stringCell(ref, value, S.plain, strings);
  }
}

/**
 * Days since 1899-12-30, which is how Excel stores a date.
 *
 * The odd epoch is Lotus 1-2-3's leap-year bug, preserved by Excel for
 * compatibility: 1900 was treated as a leap year. Starting from the 30th
 * rather than the 31st absorbs the phantom 29 February for every date after
 * March 1900, which is every date a report will contain.
 */
export function excelSerial(date) {
  const serial = date.getTime() / 86_400_000 + 25_569;
  return Math.round(serial * 100_000) / 100_000;
}

function absolute(ref) {
  return ref
    .split(':')
    .map((part) => part.replace(/^([A-Z]+)(\d+)$/, '$$$1$$$2'))
    .join(':');
}

/** A row tall enough for wrapped text across the merged A:H width. */
function textHeight(text, charsPerLine) {
  const lines = String(text ?? '')
    .split('\n')
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
  return Math.min(409, Math.max(15, lines * 15 + 4));
}
