/**
 * CSV writing.
 *
 * ## The part that is not obvious
 *
 * A CSV is opened in Excel, and Excel executes any cell that begins with `=`,
 * `+`, `-` or `@` as a formula. A tenant called `=cmd|'/c calc'!A1` is a live
 * command on the machine of whoever opens the export — the classic **CSV
 * injection**, and it is exploitable precisely because the attacker controls a
 * field they were legitimately allowed to type into.
 *
 * Quoting is not enough: Excel evaluates the formula after unquoting. The fix
 * is to prefix a dangerous leading character with a tab, which Excel treats as
 * text and which is invisible in the cell.
 *
 * Everything else here is RFC 4180: fields containing a comma, quote or newline
 * are wrapped in quotes, and embedded quotes are doubled.
 */

const NEEDS_QUOTING = /[",\n\r]/;
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCell(value) {
  if (value === null || value === undefined) return '';

  let text = value instanceof Date ? value.toISOString() : String(value);

  // Neutralise a formula before quoting, not after: the guard has to survive
  // Excel unquoting the field.
  if (FORMULA_START.test(text)) text = `\t${text}`;

  return NEEDS_QUOTING.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * @param {Array<{key: string, label: string, map?: (row: object) => unknown}>} columns
 * @param {object[]} rows
 * @returns {string}
 */
export function toCsv(columns, rows) {
  const lines = [columns.map((c) => escapeCell(c.label)).join(',')];

  for (const row of rows) {
    lines.push(columns.map((c) => escapeCell(c.map ? c.map(row) : row[c.key])).join(','));
  }

  /*
   * CRLF and a UTF-8 BOM, both for Excel. Without the BOM Excel reads the file
   * as the local codepage and mangles every non-ASCII character — a customer
   * called "Café" becomes "CafÃ©", which looks like our bug.
   */
  // eslint-disable-next-line no-irregular-whitespace -- U+FEFF is the BOM, deliberately emitted
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** Money is exported as a decimal string — a spreadsheet cannot use paise. */
export function csvMoney(minor) {
  return ((minor ?? 0) / 100).toFixed(2);
}
