import { chartXml } from './chart-xml.js';
import { formatValue, isNumeric } from './table.js';
import { renderXlsxReport, chartParams } from './xlsx-report.js';
import {
  appPropsXml,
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
 * PowerPoint report generation (module 28.04).
 *
 * A short deck somebody can present without editing:
 *
 * 1. Title — the report's name, the question, when and from what.
 * 2. Summary — the written summary and up to four key figures.
 * 3. Chart — native and editable, when the data is chart-shaped.
 * 4. Data — the table, twelve rows to a slide, at most five slides.
 * 5. How this was produced — the query, so the numbers can be checked.
 *
 * The data slides stop at sixty rows on purpose. A deck is for showing a
 * result, not for carrying it; the Excel export is where the full table goes,
 * and the slide says so.
 *
 * ## The chart carries its own workbook
 *
 * A PowerPoint chart's data lives in an Excel file embedded in the deck. Without
 * one the chart still draws, from its cache, but "Edit Data" fails — which is
 * the first thing somebody adapting a deck tries. The embedded workbook is
 * written by the same Excel writer, so the two cannot disagree.
 */

const EMU = 914_400; // per inch
const SLIDE = { cx: 12_192_000, cy: 6_858_000 }; // 16:9
const MARGIN = Math.round(0.6 * EMU);
const INK = '1F2430';
const MUTED = '6B7280';
const ACCENT = '4F46E5';
const RULE = 'E5E7EB';

export const ROWS_PER_SLIDE = 12;
export const MAX_TABLE_SLIDES = 5;
export const MAX_TABLE_COLUMNS = 7;

const MIME = {
  presentation: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
  slide: 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml',
  layout: 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml',
  master: 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml',
  theme: 'application/vnd.openxmlformats-officedocument.theme+xml',
  presProps: 'application/vnd.openxmlformats-officedocument.presentationml.presProps+xml',
  viewProps: 'application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml',
  tableStyles: 'application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml',
  chart: 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
  app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
};

/**
 * @param {import('./report-document.js').ReportDocument} report
 * @returns {Buffer}
 */
export function renderPptxReport(report) {
  /** @type {Array<{ xml: string, rels: Array<object> }>} */
  const slides = [];
  const extraParts = {};
  const overrides = {};

  slides.push(titleSlide(report));
  slides.push(summarySlide(report));

  if (report.chart) {
    const embedded = embeddedWorkbook(report);
    extraParts['ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx'] = embedded.buffer;
    extraParts['ppt/charts/chart1.xml'] = chartXml({
      ...chartParams(embedded.report, 'Sheet1'),
      externalDataRelId: 'rId1',
    });
    extraParts['ppt/charts/_rels/chart1.xml.rels'] = relsXml([
      { id: 'rId1', type: REL.package, target: '../embeddings/Microsoft_Excel_Worksheet1.xlsx' },
    ]);
    overrides['/ppt/charts/chart1.xml'] = MIME.chart;
    slides.push(chartSlide(report));
  }

  slides.push(...tableSlides(report));
  slides.push(appendixSlide(report));

  const parts = {
    '_rels/.rels': relsXml([
      { id: 'rId1', type: REL.officeDocument, target: 'ppt/presentation.xml' },
      { id: 'rId2', type: REL.core, target: 'docProps/core.xml' },
      { id: 'rId3', type: REL.extended, target: 'docProps/app.xml' },
    ]),
    'docProps/core.xml': corePropsXml({
      title: report.title,
      creator: report.workspaceName,
      created: report.generatedAt,
    }),
    'docProps/app.xml': appPropsXml(report.productName),
    'ppt/presentation.xml': presentationXml(slides.length),
    'ppt/_rels/presentation.xml.rels': relsXml([
      { id: 'rId1', type: REL.slideMaster, target: 'slideMasters/slideMaster1.xml' },
      ...slides.map((_, i) => ({ id: `rId${i + 2}`, type: REL.slide, target: `slides/slide${i + 1}.xml` })),
      { id: `rId${slides.length + 2}`, type: REL.presProps, target: 'presProps.xml' },
      { id: `rId${slides.length + 3}`, type: REL.viewProps, target: 'viewProps.xml' },
      { id: `rId${slides.length + 4}`, type: REL.theme, target: 'theme/theme1.xml' },
      { id: `rId${slides.length + 5}`, type: REL.tableStyles, target: 'tableStyles.xml' },
    ]),
    'ppt/presProps.xml': `${XML_HEADER}<p:presentationPr xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}"/>`,
    'ppt/viewProps.xml':
      `${XML_HEADER}<p:viewPr xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}">` +
      '<p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr>' +
      '<p:gridSpacing cx="76200" cy="76200"/></p:viewPr>',
    'ppt/tableStyles.xml': `${XML_HEADER}<a:tblStyleLst xmlns:a="${NS.a}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
    'ppt/theme/theme1.xml': THEME_XML,
    'ppt/slideMasters/slideMaster1.xml': MASTER_XML,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': relsXml([
      { id: 'rId1', type: REL.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: REL.theme, target: '../theme/theme1.xml' },
    ]),
    'ppt/slideLayouts/slideLayout1.xml': LAYOUT_XML,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': relsXml([
      { id: 'rId1', type: REL.slideMaster, target: '../slideMasters/slideMaster1.xml' },
    ]),
    ...extraParts,
  };

  slides.forEach((slide, i) => {
    parts[`ppt/slides/slide${i + 1}.xml`] = slide.xml;
    parts[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = relsXml([
      { id: 'rId1', type: REL.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
      ...(slide.rels ?? []),
    ]);
    overrides[`/ppt/slides/slide${i + 1}.xml`] = MIME.slide;
  });

  parts['[Content_Types].xml'] = contentTypesXml(
    {
      rels: 'application/vnd.openxmlformats-package.relationships+xml',
      xml: 'application/xml',
      xlsx: MIME.xlsx,
    },
    {
      '/ppt/presentation.xml': MIME.presentation,
      '/ppt/slideMasters/slideMaster1.xml': MIME.master,
      '/ppt/slideLayouts/slideLayout1.xml': MIME.layout,
      '/ppt/theme/theme1.xml': MIME.theme,
      '/ppt/presProps.xml': MIME.presProps,
      '/ppt/viewProps.xml': MIME.viewProps,
      '/ppt/tableStyles.xml': MIME.tableStyles,
      '/docProps/core.xml': MIME.core,
      '/docProps/app.xml': MIME.app,
      ...overrides,
    },
  );

  return zipParts(parts);
}

// =============================================================================
//  Slides
// =============================================================================

function titleSlide(report) {
  const shapes = new Shapes();
  shapes.rect({ x: 0, y: 0, cx: Math.round(0.18 * EMU), cy: SLIDE.cy, fill: ACCENT });
  shapes.text({
    x: MARGIN + EMU / 4,
    y: Math.round(2.0 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: Math.round(1.2 * EMU),
    text: report.title,
    size: 40,
    bold: true,
    anchor: 'b',
  });
  shapes.text({
    x: MARGIN + EMU / 4,
    y: Math.round(3.35 * EMU),
    cx: SLIDE.cx - 2 * MARGIN - EMU,
    cy: Math.round(1.1 * EMU),
    text: `“${report.question}”`,
    size: 18,
    colour: MUTED,
  });
  shapes.text({
    x: MARGIN + EMU / 4,
    y: SLIDE.cy - Math.round(1.2 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: Math.round(0.5 * EMU),
    text: report.metaLine,
    size: 12,
    colour: MUTED,
  });
  return { xml: slideXml(shapes) };
}

function summarySlide(report) {
  const shapes = new Shapes();
  heading(shapes, 'Summary');

  shapes.text({
    x: MARGIN,
    y: Math.round(1.45 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: Math.round(2.2 * EMU),
    text: report.summary,
    size: 18,
  });

  const figures = report.figures.slice(0, 4);
  if (figures.length > 0) {
    const gap = Math.round(0.25 * EMU);
    const width = Math.floor((SLIDE.cx - 2 * MARGIN - gap * (figures.length - 1)) / figures.length);
    const y = Math.round(4.1 * EMU);
    const height = Math.round(1.7 * EMU);

    figures.forEach((figure, i) => {
      const x = MARGIN + i * (width + gap);
      shapes.rect({ x, y, cx: width, cy: height, fill: 'F3F4F6' });
      shapes.text({
        x: x + EMU / 8,
        y: y + EMU / 10,
        cx: width - EMU / 4,
        cy: Math.round(0.4 * EMU),
        text: figure.label,
        size: 12,
        colour: MUTED,
      });
      shapes.text({
        x: x + EMU / 8,
        y: y + Math.round(0.5 * EMU),
        cx: width - EMU / 4,
        cy: Math.round(0.7 * EMU),
        text: figure.value,
        size: 28,
        bold: true,
      });
      if (figure.note) {
        shapes.text({
          x: x + EMU / 8,
          y: y + Math.round(1.2 * EMU),
          cx: width - EMU / 4,
          cy: Math.round(0.4 * EMU),
          text: figure.note,
          size: 11,
          colour: MUTED,
        });
      }
    });
  }

  return { xml: slideXml(shapes) };
}

function chartSlide(report) {
  const shapes = new Shapes();
  heading(shapes, report.chartTitle ?? report.title);
  shapes.chart({
    x: MARGIN,
    y: Math.round(1.35 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: SLIDE.cy - Math.round(1.35 * EMU) - MARGIN,
    relId: 'rId2',
  });
  return { xml: slideXml(shapes), rels: [{ id: 'rId2', type: REL.chart, target: '../charts/chart1.xml' }] };
}

function tableSlides(report) {
  const { table } = report;
  const columns = table.columns.slice(0, MAX_TABLE_COLUMNS);
  const shown = table.rows.slice(0, ROWS_PER_SLIDE * MAX_TABLE_SLIDES);
  const pages = Math.max(1, Math.ceil(shown.length / ROWS_PER_SLIDE));

  const notes = [];
  if (table.rows.length > shown.length) {
    notes.push(`Showing the first ${shown.length} of ${table.rowCount} rows.`);
  }
  if (table.columns.length > columns.length) {
    notes.push(`Showing ${columns.length} of ${table.columns.length} columns.`);
  }
  if (notes.length > 0) notes.push('The Excel export has the full table.');

  const slides = [];
  for (let page = 0; page < pages; page += 1) {
    const shapes = new Shapes();
    heading(shapes, pages > 1 ? `Data (${page + 1} of ${pages})` : 'Data');

    const rows = shown.slice(page * ROWS_PER_SLIDE, (page + 1) * ROWS_PER_SLIDE);
    if (rows.length === 0) {
      shapes.text({
        x: MARGIN,
        y: Math.round(1.5 * EMU),
        cx: SLIDE.cx - 2 * MARGIN,
        cy: EMU,
        text: 'The query returned no rows.',
        size: 18,
        colour: MUTED,
      });
    } else {
      shapes.table({
        x: MARGIN,
        y: Math.round(1.3 * EMU),
        cx: SLIDE.cx - 2 * MARGIN,
        columns,
        rows,
      });
    }

    if (notes.length > 0 && page === pages - 1) {
      shapes.text({
        x: MARGIN,
        y: SLIDE.cy - Math.round(0.55 * EMU),
        cx: SLIDE.cx - 2 * MARGIN,
        cy: Math.round(0.35 * EMU),
        text: notes.join(' '),
        size: 11,
        colour: MUTED,
      });
    }

    slides.push({ xml: slideXml(shapes) });
  }
  return slides;
}

function appendixSlide(report) {
  const shapes = new Shapes();
  heading(shapes, 'How this was produced');
  shapes.text({
    x: MARGIN,
    y: Math.round(1.3 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: Math.round(0.5 * EMU),
    text: report.sourceLine,
    size: 14,
    colour: MUTED,
  });

  const text =
    report.appendix.text.length > 1800 ? `${report.appendix.text.slice(0, 1800)}…` : report.appendix.text;
  shapes.text({
    x: MARGIN,
    y: Math.round(1.9 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: SLIDE.cy - Math.round(2.5 * EMU),
    text,
    size: 11,
    mono: true,
    fill: 'F9FAFB',
  });
  return { xml: slideXml(shapes) };
}

function heading(shapes, text) {
  shapes.text({
    x: MARGIN,
    y: Math.round(0.45 * EMU),
    cx: SLIDE.cx - 2 * MARGIN,
    cy: Math.round(0.7 * EMU),
    text,
    size: 28,
    bold: true,
  });
  shapes.rect({
    x: MARGIN,
    y: Math.round(1.12 * EMU),
    cx: Math.round(0.8 * EMU),
    cy: Math.round(0.05 * EMU),
    fill: ACCENT,
  });
}

/**
 * The workbook embedded behind the chart: the label column and the charted
 * series, nothing else, on a sheet called `Sheet1` as PowerPoint expects.
 */
function embeddedWorkbook(report) {
  const keep = [report.chart.labelKey, ...report.chart.seriesKeys];
  const columns = keep.map((key) => report.table.columns.find((c) => c.key === key));
  const table = {
    ...report.table,
    columns,
    rows: report.table.rows.map((row) => Object.fromEntries(keep.map((key) => [key, row[key]]))),
  };

  const sub = { ...report, table, chart: { ...report.chart } };
  return { buffer: renderXlsxReport(sub, { dataOnly: true }), report: sub };
}

// =============================================================================
//  Shape tree
// =============================================================================

class Shapes {
  constructor() {
    this.items = [];
    this.nextId = 2;
  }

  id() {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  rect({ x, y, cx, cy, fill }) {
    const id = this.id();
    this.items.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr>${xfrm(x, y, cx, cy)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
        `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`,
    );
  }

  text({ x, y, cx, cy, text, size = 18, bold = false, colour = INK, anchor = 't', mono = false, fill }) {
    const id = this.id();
    const paragraphs = String(text ?? '')
      .split('\n')
      .map((line) => {
        if (line === '') return `<a:p><a:endParaRPr lang="en-US" sz="${size * 100}"/></a:p>`;
        return `<a:p><a:r>${runProps({ size, bold, colour, mono })}<a:t>${escapeXml(line)}</a:t></a:r></a:p>`;
      })
      .join('');

    const background = fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>';
    const inset = fill
      ? ' lIns="137160" tIns="91440" rIns="137160" bIns="91440"'
      : ' lIns="0" tIns="0" rIns="0" bIns="0"';

    this.items.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr>${xfrm(x, y, cx, cy)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${background}</p:spPr>` +
        `<p:txBody><a:bodyPr wrap="square"${inset} anchor="${anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`,
    );
  }

  chart({ x, y, cx, cy, relId }) {
    const id = this.id();
    this.items.push(
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Chart ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
        `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm>` +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
        `<c:chart xmlns:c="${NS.c}" r:id="${relId}"/></a:graphicData></a:graphic></p:graphicFrame>`,
    );
  }

  table({ x, y, cx, columns, rows }) {
    const id = this.id();
    const rowHeight = Math.round(0.36 * EMU);
    const widths = columnWidths(columns, rows, cx);

    const cell = (text, { header = false, alignRight = false, shaded = false } = {}) => {
      let fill = shaded ? 'F9FAFB' : 'FFFFFF';
      if (header) fill = INK;
      const colour = header ? 'FFFFFF' : INK;
      const value = String(text ?? '');
      const clipped = value.length > 80 ? `${value.slice(0, 79)}…` : value;
      const run = clipped
        ? `<a:r>${runProps({ size: 11, bold: header, colour })}<a:t>${escapeXml(clipped)}</a:t></a:r>`
        : '';

      return (
        `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="${alignRight ? 'r' : 'l'}"/>${run}` +
        `<a:endParaRPr lang="en-US" sz="1100"/></a:p></a:txBody>` +
        '<a:tcPr marL="91440" marR="91440" marT="45720" marB="45720" anchor="ctr">' +
        `<a:lnL w="0"><a:noFill/></a:lnL><a:lnR w="0"><a:noFill/></a:lnR><a:lnT w="0"><a:noFill/></a:lnT>` +
        `<a:lnB w="6350"><a:solidFill><a:srgbClr val="${RULE}"/></a:solidFill></a:lnB>` +
        `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr></a:tc>`
      );
    };

    const header = `<a:tr h="${rowHeight}">${columns
      .map((c) => cell(c.label, { header: true, alignRight: isNumeric(c) }))
      .join('')}</a:tr>`;

    const body = rows
      .map(
        (row, r) =>
          `<a:tr h="${rowHeight}">${columns
            .map((c) =>
              cell(formatValue(row[c.key], c.type), { alignRight: isNumeric(c), shaded: r % 2 === 1 }),
            )
            .join('')}</a:tr>`,
      )
      .join('');

    const totalHeight = rowHeight * (rows.length + 1);

    this.items.push(
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/>` +
        '<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>' +
        `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${totalHeight}"/></p:xfrm>` +
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">' +
        `<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${widths.map((w) => `<a:gridCol w="${w}"/>`).join('')}</a:tblGrid>` +
        `${header}${body}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
    );
  }

  xml() {
    return this.items.join('');
  }
}

/** Widths proportional to content, so a date column is not as wide as a comment. */
function columnWidths(columns, rows, total) {
  const weights = columns.map((column) => {
    const longest = Math.max(
      column.label.length,
      ...rows.map((row) => Math.min(40, formatValue(row[column.key], column.type).length)),
    );
    return Math.max(6, longest);
  });

  const sum = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map((w) => Math.floor((w / sum) * total));
  // Rounding leaves a few EMU over; give them to the last column so the
  // grid adds up to the frame exactly.
  widths[widths.length - 1] += total - widths.reduce((a, b) => a + b, 0);
  return widths;
}

function runProps({ size, bold, colour, mono }) {
  const font = mono ? 'Consolas' : 'Calibri';
  return (
    `<a:rPr lang="en-US" sz="${size * 100}"${bold ? ' b="1"' : ''} dirty="0">` +
    `<a:solidFill><a:srgbClr val="${colour}"/></a:solidFill>` +
    `<a:latin typeface="${font}"/><a:cs typeface="${font}"/></a:rPr>`
  );
}

const xfrm = (x, y, cx, cy) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`;

const EMPTY_TREE =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

function slideXml(shapes) {
  return (
    `${XML_HEADER}<p:sld xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}">` +
    `<p:cSld><p:spTree>${EMPTY_TREE}${shapes.xml()}</p:spTree></p:cSld>` +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
  );
}

function presentationXml(slideCount) {
  const ids = Array.from(
    { length: slideCount },
    (_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`,
  ).join('');
  return (
    `${XML_HEADER}<p:presentation xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}" saveSubsetFonts="1">` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    `<p:sldIdLst>${ids}</p:sldIdLst>` +
    `<p:sldSz cx="${SLIDE.cx}" cy="${SLIDE.cy}"/><p:notesSz cx="6858000" cy="9144000"/>` +
    '</p:presentation>'
  );
}

const MASTER_XML =
  `${XML_HEADER}<p:sldMaster xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}">` +
  '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>' +
  `<p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>` +
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" ' +
  'accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
  '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
  '<p:txStyles>' +
  '<p:titleStyle><a:lvl1pPr><a:defRPr sz="3200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>' +
  '<p:bodyStyle><a:lvl1pPr><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:bodyStyle>' +
  '<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:otherStyle>' +
  '</p:txStyles></p:sldMaster>';

const LAYOUT_XML =
  `${XML_HEADER}<p:sldLayout xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}" type="blank" preserve="1">` +
  `<p:cSld name="Blank"><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>` +
  '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';

const fillStyle = (val) => `<a:solidFill><a:schemeClr val="${val}"/></a:solidFill>`;

const THEME_XML =
  `${XML_HEADER}<a:theme xmlns:a="${NS.a}" name="Report">` +
  '<a:themeElements>' +
  '<a:clrScheme name="Report">' +
  '<a:dk1><a:srgbClr val="1F2430"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
  '<a:dk2><a:srgbClr val="374151"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="4F46E5"/></a:accent1><a:accent2><a:srgbClr val="0EA5E9"/></a:accent2>' +
  '<a:accent3><a:srgbClr val="F59E0B"/></a:accent3><a:accent4><a:srgbClr val="10B981"/></a:accent4>' +
  '<a:accent5><a:srgbClr val="EF4444"/></a:accent5><a:accent6><a:srgbClr val="8B5CF6"/></a:accent6>' +
  '<a:hlink><a:srgbClr val="4F46E5"/></a:hlink><a:folHlink><a:srgbClr val="6D28D9"/></a:folHlink>' +
  '</a:clrScheme>' +
  '<a:fontScheme name="Report">' +
  '<a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
  '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
  '</a:fontScheme>' +
  '<a:fmtScheme name="Report">' +
  `<a:fillStyleLst>${fillStyle('phClr')}${fillStyle('phClr')}${fillStyle('phClr')}</a:fillStyleLst>` +
  '<a:lnStyleLst>' +
  '<a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
  '<a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
  '<a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
  '</a:lnStyleLst>' +
  '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>' +
  '<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
  `<a:bgFillStyleLst>${fillStyle('phClr')}${fillStyle('phClr')}${fillStyle('phClr')}</a:bgFillStyleLst>` +
  '</a:fmtScheme>' +
  '</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';
