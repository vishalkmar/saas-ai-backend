import { attr, cellReference, decodeXml, elements, innerText, relationships, unzip } from '../lib/ooxml.js';
import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * Spreadsheets and delimited files (module 14.03).
 *
 * ## A row is the unit, and the header goes on every one
 *
 * A spreadsheet chunked as flowing text is useless: the header lands in chunk
 * one and every other chunk is a wall of numbers with nothing saying what they
 * are. Retrieve "what does the Enterprise plan cost" and you get `499 | 25 |
 * true` from a chunk that never mentions a plan.
 *
 * So each row becomes a block that carries its own header, rendered as
 * `Plan: Enterprise | Price: 499 | Seats: 25`. It is more tokens per row, and
 * it is the difference between a spreadsheet that answers questions and one
 * that occupies the index.
 *
 * ## Where the header comes from
 *
 * The first non-empty row, unless it looks like data. "Looks like data" is
 * mostly "every cell is a number" — a sheet that starts with figures has no
 * header, and inventing one from the first row of values would label every
 * subsequent row with a number.
 */

/** Guard against a sheet with a million empty rows, which Excel produces easily. */
const MAX_ROWS_PER_SHEET = 20_000;

// =============================================================================
//  XLSX
// =============================================================================

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parseXlsx(buffer, { filename } = {}) {
  const builder = new DocumentBuilder('XLSX');

  const files = unzip(
    buffer,
    (path) =>
      path === 'xl/workbook.xml' ||
      path === 'xl/sharedStrings.xml' ||
      path === 'xl/_rels/workbook.xml.rels' ||
      path.startsWith('xl/worksheets/'),
  );

  if (!files['xl/workbook.xml']) {
    throw new ParseError('This does not look like an Excel workbook. It may be corrupt or renamed.');
  }

  const strings = readSharedStrings(decodeXml(files['xl/sharedStrings.xml']));
  const rels = relationships(decodeXml(files['xl/_rels/workbook.xml.rels']));
  const sheets = readSheetIndex(decodeXml(files['xl/workbook.xml']), rels);

  builder.withTitle(stripExtension(filename)).withMeta({
    sheetNames: sheets.map((sheet) => sheet.name),
    sheetCount: sheets.length,
  });

  let totalRows = 0;

  for (const sheet of sheets) {
    const bytes = files[sheet.path] ?? files[`xl/${sheet.path}`];
    if (!bytes) {
      builder.warn(`The sheet "${sheet.name}" could not be read and was skipped.`);
      continue;
    }

    // Each sheet gets a heading, so the section path can say which one a row
    // came from without every row repeating it.
    builder.add({ kind: 'heading', level: 1, text: sheet.name, sheet: sheet.name });

    const rows = readSheetRows(decodeXml(bytes), strings);
    totalRows += emitRows(builder, rows, { sheet: sheet.name });

    if (rows.length >= MAX_ROWS_PER_SHEET) {
      builder.warn(
        `"${sheet.name}" has more than ${MAX_ROWS_PER_SHEET.toLocaleString()} rows; the rest were skipped.`,
      );
    }
  }

  if (totalRows === 0) {
    throw new ParseError('This workbook has no data in it.');
  }

  return builder.withMeta({ rowCount: totalRows }).build();
}

/**
 * The first sheet of a workbook as plain rows of cell text — for an import
 * that wants the cells themselves (questions and answers), not a document.
 *
 * @param {Buffer} buffer
 * @returns {string[][]}
 */
export function readXlsxRows(buffer) {
  const files = unzip(
    buffer,
    (path) =>
      path === 'xl/workbook.xml' ||
      path === 'xl/sharedStrings.xml' ||
      path === 'xl/_rels/workbook.xml.rels' ||
      path.startsWith('xl/worksheets/'),
  );
  if (!files['xl/workbook.xml']) {
    throw new ParseError('This does not look like an Excel workbook. It may be corrupt or renamed.');
  }
  const strings = readSharedStrings(decodeXml(files['xl/sharedStrings.xml']));
  const rels = relationships(decodeXml(files['xl/_rels/workbook.xml.rels']));
  const [sheet] = readSheetIndex(decodeXml(files['xl/workbook.xml']), rels);
  const bytes = sheet && (files[sheet.path] ?? files[`xl/${sheet.path}`]);
  if (!bytes) throw new ParseError('This workbook has no readable sheet.');
  return readSheetRows(decodeXml(bytes), strings).map((row) => row.map((cell) => String(cell ?? '').trim()));
}

/** `<si>` entries, each of which may be several `<t>` runs of one string. */
function readSharedStrings(xml) {
  if (!xml) return [];
  return elements(xml, 'si').map(({ inner }) =>
    elements(inner, 't')
      .map((run) => innerText(run.inner))
      .join(''),
  );
}

/** Sheet names in workbook order, resolved to their part paths. */
function readSheetIndex(workbookXml, rels) {
  return elements(workbookXml, 'sheet')
    .map(({ attrs }, index) => {
      const relId = attr(attrs, 'r:id');
      const target = relId ? rels.get(relId) : null;

      return {
        name: attr(attrs, 'name') || `Sheet${index + 1}`,
        // The relationship target is relative to `xl/`; falling back to the
        // conventional name keeps a workbook readable when its rels are odd.
        path: target ? `xl/${target}` : `xl/worksheets/sheet${index + 1}.xml`,
      };
    })
    .filter((sheet) => sheet.name);
}

/**
 * Rows as arrays of strings, with gaps preserved.
 *
 * A spreadsheet omits its empty cells entirely, so `A1` and `C1` arrive
 * adjacent. Without resolving each cell's column from its reference, every
 * value after a gap shifts one column left and silently lands under the wrong
 * header.
 */
function readSheetRows(sheetXml, strings) {
  const rows = [];

  for (const row of elements(sheetXml, 'row')) {
    if (rows.length >= MAX_ROWS_PER_SHEET) break;

    const cells = [];
    let widest = 0;

    for (const cell of elements(row.inner, 'c')) {
      const ref = cellReference(attr(cell.attrs, 'r') ?? '');
      const column = ref ? ref.column : cells.length + 1;
      const value = readCellValue(cell, strings);

      if (value !== '') {
        cells[column - 1] = value;
        widest = Math.max(widest, column);
      }
    }

    rows.push(Array.from({ length: widest }, (_, i) => cells[i] ?? ''));
  }

  return rows;
}

function readCellValue(cell, strings) {
  const type = attr(cell.attrs, 't');

  if (type === 's') {
    const index = Number(innerText(elements(cell.inner, 'v')[0]?.inner ?? ''));
    return strings[index] ?? '';
  }

  // An inline string carries its own text rather than pointing at the table.
  if (type === 'inlineStr') {
    return elements(cell.inner, 't')
      .map((run) => innerText(run.inner))
      .join('');
  }

  /*
   * Everything else — numbers, booleans, dates, formula results — is read from
   * `<v>`, which holds the *cached* value Excel last computed.
   *
   * Formulas are deliberately not evaluated. Doing so would mean implementing a
   * spreadsheet engine, and the cached value is what the person who saved the
   * file actually saw on their screen.
   */
  const raw = innerText(elements(cell.inner, 'v')[0]?.inner ?? '');
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw;
}

// =============================================================================
//  CSV
// =============================================================================

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parseCsv(buffer, { filename } = {}) {
  const builder = new DocumentBuilder('CSV');
  const text = stripBom(buffer.toString('utf8'));

  if (!text.trim()) throw new ParseError('This file is empty.');

  const delimiter = detectDelimiter(text, filename);
  const rows = parseDelimited(text, delimiter).slice(0, MAX_ROWS_PER_SHEET);

  const emitted = emitRows(builder, rows, {});
  if (emitted === 0) throw new ParseError('This file has no data rows in it.');

  return builder
    .withTitle(stripExtension(filename))
    .withMeta({ rowCount: emitted, delimiter: delimiter === '\t' ? 'tab' : delimiter })
    .build();
}

/**
 * Guess the separator from the first line.
 *
 * `.tsv` says so in its name. Otherwise: whichever of comma, semicolon or tab
 * appears most in the header. Semicolon matters more than it looks — it is the
 * default CSV separator in every European Excel locale, and a file exported
 * from one is a single column of nonsense if it is read as comma-separated.
 */
function detectDelimiter(text, filename) {
  if (/\.tsv$/i.test(filename ?? '')) return '\t';

  const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
  const counts = [
    [',', (firstLine.match(/,/g) ?? []).length],
    [';', (firstLine.match(/;/g) ?? []).length],
    ['\t', (firstLine.match(/\t/g) ?? []).length],
  ];

  const [best, count] = counts.sort((a, b) => b[1] - a[1])[0];
  return count > 0 ? best : ',';
}

/**
 * RFC 4180, by hand.
 *
 * Splitting on the delimiter is the obvious approach and it is wrong the first
 * time a customer uploads an address book: `"Mumbai, Maharashtra"` becomes two
 * columns and every field after it is off by one for the rest of the file. A
 * quoted field can also contain the newline, which is why this is a character
 * scanner rather than a line loop.
 */
export function parseDelimited(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];

    if (quoted) {
      if (char !== '"') {
        field += char;
        continue;
      }
      // `""` inside a quoted field is one literal quote.
      if (text[i + 1] === '"') {
        field += '"';
        i += 1;
        continue;
      }
      quoted = false;
      continue;
    }

    if (char === '"' && field === '') {
      quoted = true;
      continue;
    }

    if (char === delimiter) {
      row.push(field.trim());
      field = '';
      continue;
    }

    if (char === '\n' || char === '\r') {
      // Consume the second half of a CRLF so it does not open an empty row.
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
      continue;
    }

    field += char;
  }

  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  return rows.filter((cells) => cells.some(Boolean));
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// =============================================================================
//  Shared row rendering
// =============================================================================

/**
 * Turn rows into blocks, labelling every one with the header.
 *
 * @returns {number} how many data rows were emitted
 */
function emitRows(builder, rows, { sheet }) {
  const firstIndex = rows.findIndex((cells) => cells.some(Boolean));
  if (firstIndex === -1) return 0;

  const first = rows[firstIndex];
  const hasHeader = looksLikeHeader(first);
  const header = hasHeader ? first : null;

  if (header) {
    builder.add({
      kind: 'table_row',
      cells: header,
      text: header.filter(Boolean).join(' | '),
      ...(sheet ? { sheet } : {}),
      row: firstIndex + 1,
    });
  }

  let emitted = 0;

  for (let i = hasHeader ? firstIndex + 1 : firstIndex; i < rows.length; i += 1) {
    const cells = rows[i];
    if (!cells.some(Boolean)) continue;

    const text = header
      ? cells
          .map((value, column) => {
            if (!String(value).trim()) return null;
            const label = header[column];
            return label ? `${label}: ${value}` : String(value);
          })
          .filter(Boolean)
          .join(' | ')
      : cells.filter(Boolean).join(' | ');

    if (!text) continue;

    builder.add({
      kind: 'table_row',
      cells,
      text,
      ...(sheet ? { sheet } : {}),
      row: i + 1,
    });
    emitted += 1;
  }

  return emitted;
}

/**
 * Whether the first row names the columns or is already data.
 *
 * A sheet that opens with figures has no header, and treating its first row as
 * one would label every subsequent row with a number — `1500: 1600 | 12: 14`.
 */
function looksLikeHeader(cells) {
  const filled = cells.filter((value) => String(value).trim());
  if (filled.length === 0) return false;

  const numeric = filled.filter((value) => /^-?[\d,.]+%?$/.test(String(value).trim()));
  // Any cell that is plainly a label is enough; headers are frequently mixed,
  // like `Region | 2024 | 2025`.
  return numeric.length < filled.length;
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
