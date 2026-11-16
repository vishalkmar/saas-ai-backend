import { strToU8, zipSync } from 'fflate';

/**
 * The small amount of XML and zip plumbing the Excel and PowerPoint writers
 * share (modules 28.03, 28.04).
 *
 * Both formats are zip archives of XML parts. They are written here by hand
 * rather than through a library for the same reason contracts use pdfkit and
 * not a headless browser: the documents are a handful of fixed parts with a
 * table and a chart in them, and a writer that produces exactly those parts is
 * a few hundred lines that can be read, against dependencies of several
 * megabytes that cannot.
 */

/**
 * Characters XML 1.0 does not allow at all, even escaped.
 *
 * A customer's database can hold anything, and a single vertical tab in one
 * cell makes Excel refuse the whole workbook as corrupt. They are removed
 * rather than escaped because there is no escape for them.
 */
// eslint-disable-next-line no-control-regex
const ILLEGAL_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

/** @param {unknown} value */
export function escapeXml(value) {
  return String(value ?? '')
    .replace(ILLEGAL_XML, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export const NS = {
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  c: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  main: 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  xdr: 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing',
  rels: 'http://schemas.openxmlformats.org/package/2006/relationships',
  types: 'http://schemas.openxmlformats.org/package/2006/content-types',
};

export const REL = {
  officeDocument: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  core: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  extended: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties',
  worksheet: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet',
  styles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
  sharedStrings: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings',
  drawing: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing',
  chart: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
  package: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/package',
  slide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
  slideMaster: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
  slideLayout: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
  theme: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
  presProps: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps',
  viewProps: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps',
  tableStyles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles',
};

/**
 * A `.rels` part.
 *
 * @param {Array<{id: string, type: string, target: string}>} relationships
 */
export function relsXml(relationships) {
  const body = relationships
    .map((rel) => `<Relationship Id="${rel.id}" Type="${rel.type}" Target="${escapeXml(rel.target)}"/>`)
    .join('');
  return `${XML_HEADER}<Relationships xmlns="${NS.rels}">${body}</Relationships>`;
}

/**
 * `[Content_Types].xml`.
 *
 * @param {Record<string, string>} defaults   extension → content type
 * @param {Record<string, string>} overrides  part name → content type
 */
export function contentTypesXml(defaults, overrides) {
  const d = Object.entries(defaults)
    .map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`)
    .join('');
  const o = Object.entries(overrides)
    .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
    .join('');
  return `${XML_HEADER}<Types xmlns="${NS.types}">${d}${o}</Types>`;
}

/** `docProps/core.xml` — the title and author a file manager shows. */
export function corePropsXml({ title, creator, created = new Date() }) {
  const stamp = created.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return (
    `${XML_HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${escapeXml(title)}</dc:title><dc:creator>${escapeXml(creator)}</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>` +
    '</cp:coreProperties>'
  );
}

export function appPropsXml(application) {
  return (
    `${XML_HEADER}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">` +
    `<Application>${escapeXml(application)}</Application></Properties>`
  );
}

/**
 * Zip the parts.
 *
 * `[Content_Types].xml` goes first. The format does not strictly require it,
 * but some readers sniff the first entry to decide what a file is, and costing
 * nothing to satisfy them is a good trade.
 *
 * Every entry gets the same fixed timestamp, so two runs over the same data
 * produce byte-identical files — which is what makes the writers testable
 * against a stored expectation and a re-download indistinguishable from the
 * original.
 *
 * @param {Record<string, string|Uint8Array>} parts
 */
export function zipParts(parts) {
  const mtime = new Date(Date.UTC(2020, 0, 1));
  const ordered = Object.keys(parts).sort((a, b) => {
    if (a === '[Content_Types].xml') return -1;
    if (b === '[Content_Types].xml') return 1;
    return 0;
  });

  const files = {};
  for (const name of ordered) {
    const content = parts[name];
    files[name] = [typeof content === 'string' ? strToU8(content) : content, { mtime }];
  }

  return Buffer.from(zipSync(files, { level: 6 }));
}

/** 0 → A, 25 → Z, 26 → AA. */
export function columnLetter(index) {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}
