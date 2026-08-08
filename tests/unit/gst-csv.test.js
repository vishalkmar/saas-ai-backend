import { describe, expect, it } from 'vitest';

import { csvMoney, escapeCell, toCsv } from '../../src/lib/csv.js';
import { classifySupply, formatRate, looksLikeGstin, splitTax, stateCodeOf } from '../../src/lib/gst.js';
import { amountInWords } from '../../src/lib/invoice-pdf.js';

/**
 * Phase 9, module 9.09 — the pure logic under invoicing.
 *
 * Two things are tested exhaustively here because they are the two that are
 * silent when wrong: a tax split that does not add up produces an invoice the
 * customer cannot use, and an unescaped CSV cell executes on the machine of
 * whoever opens the export.
 */

describe('GST: which tax applies', () => {
  it('charges CGST+SGST when the customer is in the supplier’s state', () => {
    const result = classifySupply({
      supplierStateCode: '27',
      recipientGstin: '27AABCU9603R1ZM',
    });
    expect(result.kind).toBe('intra_state');
  });

  it('charges IGST when the customer is in another state', () => {
    const result = classifySupply({
      supplierStateCode: '27',
      recipientGstin: '29AABCU9603R1ZM',
    });
    expect(result.kind).toBe('inter_state');
  });

  it('treats a customer outside India as an export', () => {
    const result = classifySupply({ supplierStateCode: '27', recipientCountry: 'US' });
    expect(result.kind).toBe('export');
  });

  /**
   * The place-of-supply rules say an unregistered recipient with no address on
   * record is supplied in the supplier's own state. Guessing inter-state
   * instead would under-collect one of the two state taxes.
   */
  it('assumes the supplier’s own state when nothing is known about the customer', () => {
    const result = classifySupply({ supplierStateCode: '27' });
    expect(result.kind).toBe('intra_state');
    expect(result.reason).toMatch(/unknown/i);
  });

  it('falls back to an explicit state code when there is no GSTIN', () => {
    expect(classifySupply({ supplierStateCode: '27', recipientStateCode: '27' }).kind).toBe('intra_state');
    expect(classifySupply({ supplierStateCode: '27', recipientStateCode: '07' }).kind).toBe('inter_state');
  });

  it('prefers the GSTIN over a stated address — the registration is authoritative', () => {
    const result = classifySupply({
      supplierStateCode: '27',
      recipientGstin: '29AABCU9603R1ZM',
      recipientStateCode: '27',
    });
    expect(result.kind).toBe('inter_state');
  });

  it('reads the state code off a GSTIN, and refuses nonsense', () => {
    expect(stateCodeOf('27AABCU9603R1ZM')).toBe('27');
    expect(stateCodeOf('XXAABCU9603R1ZM')).toBeNull();
    expect(stateCodeOf(null)).toBeNull();
    expect(stateCodeOf('2')).toBeNull();
  });

  it('format-checks a GSTIN without pretending to validate it', () => {
    expect(looksLikeGstin('27AABCU9603R1ZM')).toBe(true);
    expect(looksLikeGstin('27AABCU9603R1Z')).toBe(false); // 14 chars
    expect(looksLikeGstin('nonsense')).toBe(false);
    expect(looksLikeGstin(null)).toBe(false);
  });
});

describe('GST: splitting the tax', () => {
  /**
   * The invariant that matters. The components must sum to **exactly** the tax
   * already stored on the invoice — a paise of drift makes the PDF disagree
   * with the database, and the customer notices before we do.
   */
  it.each([0, 1, 2, 3, 99, 100, 999_999, 1_799_982, 7_199_982])(
    'components sum exactly to %i paise, both ways',
    (taxMinor) => {
      for (const kind of ['intra_state', 'inter_state']) {
        const { components, totalMinor } = splitTax({ taxMinor, taxRateBps: 1800, kind });
        const sum = components.reduce((s, c) => s + c.amountMinor, 0);

        expect(sum).toBe(taxMinor);
        expect(totalMinor).toBe(taxMinor);
        for (const c of components) expect(Number.isInteger(c.amountMinor)).toBe(true);
      }
    },
  );

  it('halves the rate for CGST and SGST', () => {
    const { components } = splitTax({ taxMinor: 1000, taxRateBps: 1800, kind: 'intra_state' });
    expect(components.map((c) => c.label)).toEqual(['CGST', 'SGST']);
    expect(components.every((c) => c.rateBps === 900)).toBe(true);
  });

  it('keeps the full rate for IGST', () => {
    const { components } = splitTax({ taxMinor: 1000, taxRateBps: 1800, kind: 'inter_state' });
    expect(components).toEqual([{ label: 'IGST', rateBps: 1800, amountMinor: 1000 }]);
  });

  it('gives the odd paise to CGST rather than losing or inventing one', () => {
    const { components } = splitTax({ taxMinor: 101, taxRateBps: 1800, kind: 'intra_state' });
    expect(components[0].amountMinor).toBe(51); // CGST
    expect(components[1].amountMinor).toBe(50); // SGST
  });

  it('charges nothing on an export', () => {
    const { components, totalMinor } = splitTax({
      taxMinor: 1000,
      taxRateBps: 1800,
      kind: 'export',
    });
    expect(components).toEqual([]);
    expect(totalMinor).toBe(0);
  });

  it('formats a rate readably', () => {
    expect(formatRate(1800)).toBe('18%');
    expect(formatRate(900)).toBe('9%');
    expect(formatRate(500)).toBe('5%');
  });
});

describe('amount in words — Indian numbering', () => {
  it.each([
    [11_799_882, 'Rupees One Lakh Seventeen Thousand Nine Hundred Ninety Eight and Eighty Two Paise Only'],
    [100, 'Rupees One Only'],
    [99, 'Rupees Zero and Ninety Nine Paise Only'],
    [0, 'Rupees Zero Only'],
    [10_000_000, 'Rupees One Lakh Only'],
    [100_000_000_0, 'Rupees One Crore Only'],
    [1_500, 'Rupees Fifteen Only'],
  ])('%i paise reads correctly', (minor, expected) => {
    expect(amountInWords(minor)).toBe(expected);
  });

  it('groups in lakhs and crores, not millions', () => {
    // 12,34,567 rupees — Western numbering would say "one million two hundred
    // thirty four thousand", which is not what an Indian invoice says.
    expect(amountInWords(123_456_700)).toBe(
      'Rupees Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven Only',
    );
  });

  it('falls back to the ISO code for a non-rupee currency', () => {
    expect(amountInWords(12_345, 'USD')).toBe('USD 123.45');
  });
});

describe('CSV export', () => {
  /**
   * Excel executes any cell beginning with `=`, `+`, `-` or `@`. A tenant named
   * `=cmd|'/c calc'!A1` is a live command on the machine of whoever opens the
   * export — and the attacker controls that field legitimately, by typing their
   * own company name.
   */
  it.each(["=cmd|'/c calc'!A1", '+1+1', '-2+3', '@SUM(A1)', '\tstarts with tab'])(
    'neutralises the formula %s',
    (evil) => {
      expect(escapeCell(evil).startsWith('\t')).toBe(true);
    },
  );

  it('leaves ordinary text alone', () => {
    expect(escapeCell('Acme Retail')).toBe('Acme Retail');
    expect(escapeCell('INV-2026-0001')).toBe('INV-2026-0001');
  });

  it('quotes commas, quotes and newlines per RFC 4180', () => {
    expect(escapeCell('Has,comma')).toBe('"Has,comma"');
    expect(escapeCell('Has"quote')).toBe('"Has""quote"');
    expect(escapeCell('Has\nnewline')).toBe('"Has\nnewline"');
  });

  it('renders null and undefined as empty, not as the words', () => {
    expect(escapeCell(null)).toBe('');
    expect(escapeCell(undefined)).toBe('');
  });

  it('writes a BOM and CRLF so Excel does not mangle non-ASCII', () => {
    const csv = toCsv([{ label: 'Name', key: 'n' }], [{ n: 'Café' }]);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('Café');
  });

  it('maps values through a column mapper when given one', () => {
    const csv = toCsv([{ label: 'Total', map: (r) => csvMoney(r.totalMinor) }], [{ totalMinor: 4_719_882 }]);
    expect(csv).toContain('47198.82');
  });

  it('exports money as a decimal — a spreadsheet cannot use paise', () => {
    expect(csvMoney(4_719_882)).toBe('47198.82');
    expect(csvMoney(0)).toBe('0.00');
    expect(csvMoney(null)).toBe('0.00');
  });
});
