/**
 * Indian GST: working out which tax applies, and splitting it.
 *
 * Pure functions, no database, no config import — everything comes in as an
 * argument so the rules can be tested exhaustively without standing anything up.
 *
 * ## The one rule that matters
 *
 * GST is split by **place of supply**, not by where the money lands:
 *
 * - Recipient in the **same state** as the supplier → **CGST + SGST**, half the
 *   rate each.
 * - Recipient in a **different state**, or a union territory the supplier is not
 *   in → **IGST** at the full rate.
 * - Recipient **outside India** → export of service. Zero-rated, but only with
 *   an LUT on file; otherwise IGST applies and is reclaimed. We charge nothing
 *   and say so on the document, because charging Indian GST to a foreign
 *   customer is worse than the reverse.
 *
 * The total is identical either way. Getting the *split* wrong does not change
 * what the customer pays — it makes the invoice unusable for input tax credit,
 * which they discover at audit, months later.
 */

/** The 2-digit state code that starts every GSTIN. */
export function stateCodeOf(gstin) {
  if (typeof gstin !== 'string' || gstin.length < 2) return null;
  const code = gstin.slice(0, 2);
  return /^\d{2}$/.test(code) ? code : null;
}

/**
 * A GSTIN is 15 characters: 2 state + 10 PAN + 1 entity + 1 'Z' + 1 checksum.
 *
 * Format-checked only. There is no way to confirm a GSTIN is *real* without
 * calling the GST portal, so this rejects obvious typos and nothing more —
 * claiming more validation than this is done would be worse than claiming less.
 */
export function looksLikeGstin(value) {
  return typeof value === 'string' && /^\d{2}[A-Z]{5}\d{4}[A-Z]\d[A-Z][\dA-Z]$/.test(value.trim());
}

/**
 * Which taxes apply to this supply.
 *
 * @param {object} params
 * @param {string} params.supplierStateCode  2-digit code from the supplier GSTIN
 * @param {string|null} [params.recipientGstin]
 * @param {string|null} [params.recipientStateCode] used when the recipient has no GSTIN
 * @param {string} [params.recipientCountry] ISO-2; anything but IN is an export
 * @returns {{kind: 'intra_state'|'inter_state'|'export', reason: string}}
 */
export function classifySupply({
  supplierStateCode,
  recipientGstin = null,
  recipientStateCode = null,
  recipientCountry = 'IN',
}) {
  if ((recipientCountry ?? 'IN').toUpperCase() !== 'IN') {
    return { kind: 'export', reason: 'Export of service — recipient is outside India' };
  }

  const recipientCode = stateCodeOf(recipientGstin) ?? recipientStateCode ?? null;

  /*
   * No recipient state at all. This happens with an unregistered customer whose
   * address we never captured, and it is treated as **intra-state** — the
   * supplier's own state — because that is what the place-of-supply rules say
   * for an unregistered recipient with no address on record. Guessing
   * inter-state instead would under-collect one of the two state taxes.
   */
  if (!recipientCode) {
    return { kind: 'intra_state', reason: 'Recipient state unknown — supplier state assumed' };
  }

  return recipientCode === supplierStateCode
    ? { kind: 'intra_state', reason: 'Recipient is in the supplier’s state' }
    : { kind: 'inter_state', reason: 'Recipient is in a different state' };
}

/**
 * Split a tax amount into its components.
 *
 * **The already-computed total is the input**, not the rate. The invoice's
 * `taxMinor` was calculated and stored when the invoice was raised; recomputing
 * it here from the rate could produce a different number by a paise and make
 * the PDF disagree with the database. So the split divides what is already
 * there, and the halves are made to add back up exactly.
 *
 * @param {object} params
 * @param {number} params.taxMinor    total tax already on the invoice
 * @param {number} params.taxRateBps  the rate it was computed at
 * @param {'intra_state'|'inter_state'|'export'} params.kind
 * @returns {{components: Array<{label: string, rateBps: number, amountMinor: number}>, totalMinor: number}}
 */
export function splitTax({ taxMinor, taxRateBps, kind }) {
  if (kind === 'export' || taxMinor <= 0) {
    return { components: [], totalMinor: 0 };
  }

  if (kind === 'inter_state') {
    return {
      components: [{ label: 'IGST', rateBps: taxRateBps, amountMinor: taxMinor }],
      totalMinor: taxMinor,
    };
  }

  // Halved, with the remainder given to CGST so the two always sum to exactly
  // the invoice's tax. An odd number of paise split as two rounded halves would
  // otherwise be a paise over or under.
  const half = Math.floor(taxMinor / 2);
  const cgst = taxMinor - half;
  const halfRate = taxRateBps / 2;

  return {
    components: [
      { label: 'CGST', rateBps: halfRate, amountMinor: cgst },
      { label: 'SGST', rateBps: halfRate, amountMinor: half },
    ],
    totalMinor: taxMinor,
  };
}

/** `1800` → `18%`, `900` → `9%`, `250` → `2.5%`. */
export function formatRate(bps) {
  const percent = bps / 100;
  return `${Number.isInteger(percent) ? percent : percent.toFixed(2).replace(/0$/, '')}%`;
}
