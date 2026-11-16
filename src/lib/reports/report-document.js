import { renderPdfReport } from './pdf-report.js';
import { renderPptxReport } from './pptx-report.js';
import { chooseChart, keyFigures } from './table.js';
import { renderXlsxReport } from './xlsx-report.js';

/**
 * One description of a report, rendered three ways (modules 28.02–28.04).
 *
 * Every renderer takes the same `ReportDocument`. The chart, the key figures
 * and the summary are decided once, here and in `report.service.js`, so the
 * PDF, the workbook and the deck of the same report always agree — a customer
 * who downloads two formats must never find two different totals.
 *
 * @typedef {object} ReportDocument
 * @property {string} title
 * @property {string} question
 * @property {Date} generatedAt
 * @property {string} workspaceName
 * @property {string} productName
 * @property {string} metaLine         "Generated 15 Nov 2026 · Workspace activity · 12 rows"
 * @property {string} sourceLine       what the data came from, in a sentence
 * @property {string} summary
 * @property {Array<{label: string, value: string, note?: string}>} figures
 * @property {import('./table.js').ResultTable} table
 * @property {import('./table.js').ChartSpec|null} chart
 * @property {string} [chartTitle]
 * @property {{ kind: 'plan'|'sql', text: string }} appendix
 */

export const FORMATS = {
  PDF: { extension: 'pdf', contentType: 'application/pdf', feature: 'reports_pdf', label: 'PDF' },
  XLSX: {
    extension: 'xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    feature: 'reports_excel',
    label: 'Excel',
  },
  PPTX: {
    extension: 'pptx',
    contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    feature: 'reports_ppt',
    label: 'PowerPoint',
  },
};

/**
 * Assemble the document from a result table and the words around it.
 *
 * @param {object} params
 * @param {import('./table.js').ResultTable} params.table
 * @param {'bar'|'line'|'none'} [params.chartPreference]
 * @returns {{ chart: import('./table.js').ChartSpec|null, figures: ReportDocument['figures'] }}
 */
export function decideVisuals({ table, chartPreference }) {
  const chart = chooseChart(table, { preference: chartPreference });
  return { chart, figures: keyFigures(table, chart) };
}

/**
 * @param {'PDF'|'XLSX'|'PPTX'} format
 * @param {ReportDocument} document
 * @returns {Promise<Buffer>}
 */
export async function renderReport(format, document) {
  switch (format) {
    case 'PDF':
      return renderPdfReport(document);
    case 'XLSX':
      return renderXlsxReport(document);
    case 'PPTX':
      return renderPptxReport(document);
    default:
      throw new Error(`Unknown report format: ${format}`);
  }
}
