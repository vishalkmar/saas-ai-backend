import { z } from 'zod';

/**
 * Who the invoice is *from*.
 *
 * These belong in configuration, not in the code, because they change when the
 * business moves office or registers in a new state — and because a staging
 * deployment must not issue documents carrying the real company's GSTIN.
 *
 * Read straight from `process.env` rather than through `src/config/env.js`: the
 * env module validates what the *application* needs to run, and the API runs
 * perfectly well without an invoice address. What it cannot do is issue a valid
 * tax invoice, which is why `assertInvoiceable()` exists and is called at the
 * point of rendering rather than at boot.
 */
const schema = z.object({
  COMPANY_LEGAL_NAME: z.string().default('Your Company Private Limited'),
  COMPANY_ADDRESS_LINE1: z.string().default(''),
  COMPANY_ADDRESS_LINE2: z.string().default(''),
  COMPANY_CITY: z.string().default(''),
  COMPANY_STATE: z.string().default(''),
  /// Two-digit GST state code. It is the first two digits of the GSTIN, and it
  /// is what decides CGST+SGST versus IGST.
  COMPANY_STATE_CODE: z.string().default(''),
  COMPANY_POSTAL_CODE: z.string().default(''),
  COMPANY_COUNTRY: z.string().default('IN'),
  COMPANY_GSTIN: z.string().default(''),
  COMPANY_PAN: z.string().default(''),
  COMPANY_EMAIL: z.string().default(''),
  COMPANY_PHONE: z.string().default(''),
  COMPANY_WEBSITE: z.string().default(''),
  /// SAC 998314 — "information technology infrastructure and support services".
  /// Printed per line; a wrong code is the customer's problem at audit, so it
  /// is configurable rather than hard-coded.
  COMPANY_SAC_CODE: z.string().default('998314'),
  /// Shown under the totals. Bank details, payment terms, whatever the finance
  /// team wants on every invoice.
  INVOICE_FOOTER_NOTE: z.string().default(''),
});

const raw = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => value !== undefined && value !== ''),
);

const parsed = schema.parse(raw);

export const company = Object.freeze({
  legalName: parsed.COMPANY_LEGAL_NAME,
  addressLine1: parsed.COMPANY_ADDRESS_LINE1,
  addressLine2: parsed.COMPANY_ADDRESS_LINE2,
  city: parsed.COMPANY_CITY,
  state: parsed.COMPANY_STATE,
  stateCode: parsed.COMPANY_STATE_CODE,
  postalCode: parsed.COMPANY_POSTAL_CODE,
  country: parsed.COMPANY_COUNTRY,
  gstin: parsed.COMPANY_GSTIN,
  pan: parsed.COMPANY_PAN,
  email: parsed.COMPANY_EMAIL,
  phone: parsed.COMPANY_PHONE,
  website: parsed.COMPANY_WEBSITE,
  sacCode: parsed.COMPANY_SAC_CODE,
  footerNote: parsed.INVOICE_FOOTER_NOTE,
});

/**
 * What is missing before these documents are legally usable invoices.
 *
 * A PDF that says "Tax Invoice" and omits the supplier's GSTIN is not one, and
 * a business customer cannot claim input tax credit against it. Rather than
 * refuse to render — which would block development entirely — the renderer
 * marks the document **PROFORMA** and prints what is missing on it, so the gap
 * is visible on the artefact itself instead of in a config file nobody reads.
 *
 * @returns {string[]} empty when the document can be a real tax invoice
 */
export function missingInvoiceFields() {
  const missing = [];
  if (!company.gstin) missing.push('COMPANY_GSTIN');
  if (!company.stateCode) missing.push('COMPANY_STATE_CODE');
  if (!company.addressLine1) missing.push('COMPANY_ADDRESS_LINE1');
  if (!company.city) missing.push('COMPANY_CITY');
  if (!company.state) missing.push('COMPANY_STATE');
  return missing;
}

export function isInvoiceable() {
  return missingInvoiceFields().length === 0;
}
