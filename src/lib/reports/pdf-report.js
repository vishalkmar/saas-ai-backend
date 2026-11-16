import PDFDocument from 'pdfkit';

import { SERIES_COLOURS } from './chart-xml.js';
import { formatValue, isNumeric } from './table.js';

/**
 * PDF report generation (module 28.02).
 *
 * The spec asks for a "reportlab-style pipeline": draw the document directly
 * rather than render HTML in a browser. That is pdfkit, already used for
 * contracts and invoices, for the same reason given there — a headless browser
 * is hundreds of megabytes per deploy for a document that is a heading, a
 * paragraph, four numbers, a chart and a table.
 *
 * ## Layout
 *
 * Portrait A4, or landscape once the table has more than six columns — past
 * that a portrait page either squeezes every cell to an ellipsis or wraps every
 * row to three lines, and neither is readable. Long cell values are cut to the
 * column width with an ellipsis rather than wrapped, so a row is one line and a
 * reader can follow it across.
 *
 * ## Fonts
 *
 * The standard PDF fonts cover Western European text only. Characters outside
 * that set (Devanagari, CJK, emoji) are replaced with `?` rather than emitted
 * as garbage glyphs. Embedding a Unicode font is the fix, and is noted in
 * `docs/reports.md` as a known limitation.
 */

const INK = '#1f2430';
const MUTED = '#6b7280';
const RULE = '#e5e7eb';
const SHADE = '#f9fafb';
const TILE = '#f3f4f6';

const MARGIN = 48;
const ROW_HEIGHT = 18;
const HEADER_HEIGHT = 22;
export const LANDSCAPE_AFTER_COLUMNS = 6;

/**
 * @param {import('./report-document.js').ReportDocument} report
 * @returns {Promise<Buffer>}
 */
export function renderPdfReport(report) {
  return new Promise((resolve, reject) => {
    const landscape = report.table.columns.length > LANDSCAPE_AFTER_COLUMNS;
    const doc = new PDFDocument({
      size: 'A4',
      layout: landscape ? 'landscape' : 'portrait',
      margins: { top: MARGIN, bottom: MARGIN + 16, left: MARGIN, right: MARGIN },
      bufferPages: true,
      info: {
        Title: safe(report.title),
        Author: safe(report.workspaceName),
        Subject: safe(report.question),
        Creator: safe(report.productName),
        // A fixed date in the metadata, so the same report renders to the same
        // bytes. The generated time is printed on the page, where it matters.
        CreationDate: report.generatedAt,
      },
    });

    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {
      cover(doc, report);
      figures(doc, report.figures);
      if (report.chart) chart(doc, report);
      table(doc, report);
      appendix(doc, report);
      footers(doc, report);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

// =============================================================================

const contentWidth = (doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
const bottomLimit = (doc) => doc.page.height - doc.page.margins.bottom;

function ensureSpace(doc, height) {
  if (doc.y + height > bottomLimit(doc)) doc.addPage();
}

function cover(doc, report) {
  const x = doc.page.margins.left;
  const width = contentWidth(doc);

  doc
    .fillColor(MUTED)
    .font('Helvetica')
    .fontSize(8)
    .text(safe(`REPORT  ·  ${report.workspaceName}`.toUpperCase()), x, doc.y, {
      width,
      characterSpacing: 0.6,
    });
  doc.moveDown(0.8);

  doc.fillColor(INK).font('Helvetica-Bold').fontSize(20).text(safe(report.title), { width });
  doc.moveDown(0.3);
  doc
    .fillColor(MUTED)
    .font('Helvetica-Oblique')
    .fontSize(10)
    .text(safe(`“${report.question}”`), { width });
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(9).text(safe(report.metaLine), { width });
  doc.moveDown(0.8);

  rule(doc);
  doc.moveDown(0.8);

  sectionHeading(doc, 'Summary');
  doc.fillColor(INK).font('Helvetica').fontSize(10.5).text(safe(report.summary), { width, lineGap: 2 });
  doc.moveDown(1);
}

function figures(doc, list) {
  if (list.length === 0) return;

  const x = doc.page.margins.left;
  const width = contentWidth(doc);
  const gap = 10;
  const count = Math.min(list.length, 4);
  const tileWidth = (width - gap * (count - 1)) / count;
  const tileHeight = 58;

  ensureSpace(doc, tileHeight + 16);
  const y = doc.y;

  list.slice(0, 4).forEach((figure, i) => {
    const left = x + i * (tileWidth + gap);
    doc.save().roundedRect(left, y, tileWidth, tileHeight, 4).fill(TILE).restore();

    doc
      .fillColor(MUTED)
      .font('Helvetica')
      .fontSize(8)
      .text(fit(doc, figure.label, tileWidth - 16), left + 8, y + 8, {
        width: tileWidth - 16,
        lineBreak: false,
      });
    doc
      .fillColor(INK)
      .font('Helvetica-Bold')
      .fontSize(15)
      .text(fit(doc, figure.value, tileWidth - 16), left + 8, y + 21, {
        width: tileWidth - 16,
        lineBreak: false,
      });
    if (figure.note) {
      doc
        .fillColor(MUTED)
        .font('Helvetica')
        .fontSize(8)
        .text(fit(doc, figure.note, tileWidth - 16), left + 8, y + 42, {
          width: tileWidth - 16,
          lineBreak: false,
        });
    }
  });

  doc.x = x;
  doc.y = y + tileHeight + 18;
}

/**
 * Bars or a line, drawn directly.
 *
 * Axis labels are thinned to fit — every second, third, … label — rather than
 * rotated, because rotated text in a PDF is hard to read and harder to select.
 */
function chart(doc, report) {
  const { table, chart: spec } = report;
  const x0 = doc.page.margins.left;
  const width = contentWidth(doc);
  const height = 210;

  ensureSpace(doc, height + 60);
  sectionHeading(doc, report.chartTitle ?? 'Chart');

  const top = doc.y + 4;
  const legendHeight = spec.seriesKeys.length > 1 ? 16 : 0;
  const axisLabelWidth = 46;
  const plot = { x: x0 + axisLabelWidth, y: top, w: width - axisLabelWidth, h: height - 28 - legendHeight };

  const labelColumn = table.columns.find((c) => c.key === spec.labelKey);
  const series = spec.seriesKeys.map((key) => table.columns.find((c) => c.key === key));
  const values = table.rows
    .flatMap((row) => spec.seriesKeys.map((key) => row[key]))
    .filter((v) => typeof v === 'number');

  const max = niceCeiling(Math.max(0, ...values));
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const yOf = (v) => plot.y + plot.h - ((v - min) / span) * plot.h;

  // Gridlines and the value axis.
  doc.font('Helvetica').fontSize(7).fillColor(MUTED);
  for (let i = 0; i <= 4; i += 1) {
    const v = min + (span * i) / 4;
    const y = yOf(v);
    doc
      .save()
      .moveTo(plot.x, y)
      .lineTo(plot.x + plot.w, y)
      .lineWidth(0.5)
      .strokeColor(RULE)
      .stroke()
      .restore();
    doc.text(
      formatValue(v, series[0].type === 'integer' && Number.isInteger(v) ? 'integer' : 'decimal'),
      x0,
      y - 3.5,
      {
        width: axisLabelWidth - 6,
        align: 'right',
        lineBreak: false,
      },
    );
  }

  const n = table.rows.length;
  const slot = plot.w / n;

  if (spec.type === 'line') {
    series.forEach((column, s) => {
      const colour = `#${SERIES_COLOURS[s % SERIES_COLOURS.length]}`;
      const points = table.rows
        .map((row, i) =>
          typeof row[column.key] === 'number' ? [plot.x + slot * (i + 0.5), yOf(row[column.key])] : null,
        )
        .filter(Boolean);

      if (points.length > 1) {
        doc.save().moveTo(points[0][0], points[0][1]);
        for (const [px, py] of points.slice(1)) doc.lineTo(px, py);
        doc.lineWidth(1.6).strokeColor(colour).stroke().restore();
      }
      for (const [px, py] of points) doc.save().circle(px, py, 2).fill(colour).restore();
    });
  } else {
    const groupWidth = slot * 0.72;
    const barWidth = groupWidth / series.length;
    const baseline = yOf(0);

    table.rows.forEach((row, i) => {
      series.forEach((column, s) => {
        const v = row[column.key];
        if (typeof v !== 'number') return;
        const left = plot.x + slot * i + (slot - groupWidth) / 2 + s * barWidth;
        const y = yOf(v);
        doc
          .save()
          .rect(left, Math.min(y, baseline), Math.max(barWidth - 1, 0.5), Math.abs(baseline - y))
          .fill(`#${SERIES_COLOURS[s % SERIES_COLOURS.length]}`)
          .restore();
      });
    });
  }

  // Category labels, thinned so they never overlap.
  doc.font('Helvetica').fontSize(7).fillColor(MUTED);
  const labels = table.rows.map((row) => formatValue(row[spec.labelKey], labelColumn.type));
  const widest = Math.max(...labels.map((l) => doc.widthOfString(safe(l)))) + 6;
  const every = Math.max(1, Math.ceil(widest / slot));

  labels.forEach((label, i) => {
    if (i % every !== 0) return;
    const cx = plot.x + slot * (i + 0.5);
    const w = slot * every;
    doc.text(fit(doc, label, w), cx - w / 2, plot.y + plot.h + 5, {
      width: w,
      align: 'center',
      lineBreak: false,
    });
  });

  if (legendHeight > 0) {
    let lx = plot.x;
    const ly = plot.y + plot.h + 20;
    series.forEach((column, s) => {
      doc
        .save()
        .rect(lx, ly + 1, 8, 8)
        .fill(`#${SERIES_COLOURS[s % SERIES_COLOURS.length]}`)
        .restore();
      doc.fillColor(INK).text(safe(column.label), lx + 12, ly + 1, { lineBreak: false });
      lx += 24 + doc.widthOfString(safe(column.label));
    });
  }

  doc.x = x0;
  doc.y = top + height + 8;
}

function table(doc, report) {
  const { table: data } = report;
  const x0 = doc.page.margins.left;
  const width = contentWidth(doc);

  ensureSpace(doc, HEADER_HEIGHT + ROW_HEIGHT * 3 + 24);
  sectionHeading(doc, 'Data');

  if (data.rows.length === 0) {
    doc.fillColor(MUTED).font('Helvetica').fontSize(10).text('The query returned no rows.');
    doc.moveDown(1);
    return;
  }

  const widths = columnWidths(doc, data, width);

  const drawHeader = () => {
    const y = doc.y;
    doc.save().rect(x0, y, width, HEADER_HEIGHT).fill(INK).restore();
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff');
    let x = x0;
    data.columns.forEach((column, i) => {
      doc.text(fit(doc, column.label, widths[i] - 10), x + 5, y + 7, {
        width: widths[i] - 10,
        align: isNumeric(column) ? 'right' : 'left',
        lineBreak: false,
      });
      x += widths[i];
    });
    doc.y = y + HEADER_HEIGHT;
  };

  drawHeader();
  doc.font('Helvetica').fontSize(8);

  data.rows.forEach((row, r) => {
    if (doc.y + ROW_HEIGHT > bottomLimit(doc)) {
      doc.addPage();
      drawHeader();
      doc.font('Helvetica').fontSize(8);
    }

    const y = doc.y;
    if (r % 2 === 1) doc.save().rect(x0, y, width, ROW_HEIGHT).fill(SHADE).restore();

    doc.fillColor(INK);
    let x = x0;
    data.columns.forEach((column, i) => {
      doc.text(fit(doc, formatValue(row[column.key], column.type), widths[i] - 10), x + 5, y + 5, {
        width: widths[i] - 10,
        align: isNumeric(column) ? 'right' : 'left',
        lineBreak: false,
      });
      x += widths[i];
    });

    doc.y = y + ROW_HEIGHT;
  });

  doc.x = x0;
  doc.moveDown(0.6);
  if (data.truncated) {
    doc
      .fillColor(MUTED)
      .fontSize(8)
      .text(`The result was cut off at ${data.rowCount} rows.`, x0, doc.y, { width });
  }
  doc.moveDown(1);
}

function appendix(doc, report) {
  const width = contentWidth(doc);
  ensureSpace(doc, 90);
  sectionHeading(doc, 'How this was produced');

  doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(safe(report.sourceLine), { width });
  doc.moveDown(0.5);
  doc.fillColor(INK).font('Courier').fontSize(7.5).text(safe(report.appendix.text), { width, lineGap: 1 });
}

function footers(doc, report) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const y = doc.page.height - doc.page.margins.bottom + 22;
    const x = doc.page.margins.left;
    const width = contentWidth(doc);

    // Writing inside the bottom margin would otherwise make pdfkit add a page.
    const saved = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5);
    doc.text(fit(doc, report.title, width * 0.7), x, y, { width: width * 0.7, lineBreak: false });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, x, y, {
      width,
      align: 'right',
      lineBreak: false,
    });

    doc.page.margins.bottom = saved;
  }
}

// =============================================================================

function sectionHeading(doc, text) {
  doc
    .fillColor(INK)
    .font('Helvetica-Bold')
    .fontSize(11)
    .text(safe(text), doc.page.margins.left, doc.y, {
      width: contentWidth(doc),
    });
  doc.moveDown(0.4);
}

function rule(doc) {
  const x = doc.page.margins.left;
  doc
    .save()
    .moveTo(x, doc.y)
    .lineTo(x + contentWidth(doc), doc.y)
    .lineWidth(0.7)
    .strokeColor(RULE)
    .stroke()
    .restore();
}

/**
 * Column widths from content: measured on a sample, each column at least wide
 * enough for its header's first word, then scaled to the page.
 */
function columnWidths(doc, data, total) {
  doc.font('Helvetica').fontSize(8);
  const sample = data.rows.slice(0, 100);

  const natural = data.columns.map((column) => {
    const longest = Math.max(
      doc.widthOfString(safe(column.label)),
      ...sample.map((row) => doc.widthOfString(safe(formatValue(row[column.key], column.type)))),
    );
    return Math.min(220, Math.max(40, longest + 12));
  });

  const sum = natural.reduce((a, b) => a + b, 0);
  return natural.map((w) => (w / sum) * total);
}

/** Cut `text` to `width` at the current font, with an ellipsis. */
function fit(doc, text, width) {
  const value = safe(text);
  if (doc.widthOfString(value) <= width) return value;

  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (doc.widthOfString(`${value.slice(0, mid)}…`) <= width) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? `${value.slice(0, low)}…` : '';
}

/**
 * Keep to what the standard fonts can draw.
 *
 * WinAnsi: printable ASCII, Latin-1, and the typographic punctuation Windows
 * code page 1252 adds. Anything else would be drawn as an unrelated glyph,
 * which is worse than an honest `?`.
 */
const WIN_ANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

export function safe(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0);
    if (ch === '\n' || ch === '\t') out += ch;
    else if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(ch)) {
      out += ch;
    } else if (code < 0x20) continue;
    else out += '?';
  }
  return out;
}

/** 87 → 100, 1234 → 1500: a top gridline at a round number. */
function niceCeiling(value) {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  for (const step of steps) {
    if (value <= step * magnitude) return step * magnitude;
  }
  return 10 * magnitude;
}
