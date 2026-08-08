import PDFDocument from 'pdfkit';

/**
 * Invoice PDF rendering (module 9.01).
 *
 * A separate renderer from `pdf.js`, which draws contracts. They look like the
 * same job and are not: a contract is flowing prose with a signature block, an
 * invoice is a fixed masthead, two address blocks, a rigid table and a totals
 * ladder. Sharing one renderer would mean a set of options where half are
 * ignored depending on the document — and a change to contract layout silently
 * moving a number on an invoice.
 *
 * Same deliberate choice as contracts: **pdfkit, not a headless browser.**
 * Puppeteer would render arbitrary HTML at the cost of ~300 MB of Chromium in
 * every deploy, to lay out a table.
 *
 * ## The document has to be honest about what it is
 *
 * If the supplier's GST details are not configured, this prints **PROFORMA
 * INVOICE** and lists what is missing, rather than printing "TAX INVOICE" on a
 * document that legally is not one. A customer who files a proforma as a tax
 * invoice discovers the problem at audit; a customer handed something clearly
 * marked proforma asks us about it the same day.
 */

const PAGE = { size: 'A4', margins: { top: 48, bottom: 64, left: 48, right: 48 } };
const INK = '#1f2430';
const MUTED = '#6b7280';
const FAINT = '#9aa1ad';
const RULE = '#d8dbe2';
const HEAD_BG = '#f3f4f6';

/** Where each column of the line-item table starts and how wide it is. */
const COLS = [
  { key: 'index', label: '#', width: 24, align: 'left' },
  { key: 'description', label: 'Description', width: 214, align: 'left' },
  { key: 'sac', label: 'SAC', width: 54, align: 'left' },
  { key: 'quantity', label: 'Qty', width: 36, align: 'right' },
  { key: 'unit', label: 'Rate', width: 82, align: 'right' },
  { key: 'amount', label: 'Amount', width: 89, align: 'right' },
];

/**
 * @param {object} params
 * @param {object} params.invoice   with lineItems and payments loaded
 * @param {object} params.tenant    the bill-to party
 * @param {object} params.company   the supplier — see src/config/company.js
 * @param {{kind: string, reason: string}} params.supply
 * @param {{components: Array, totalMinor: number}} params.tax
 * @param {string[]} [params.missingFields] non-empty ⇒ render as proforma
 * @returns {Promise<Buffer>}
 */
export function renderInvoicePdf({ invoice, tenant, company, supply, tax, missingFields = [] }) {
  return new Promise((resolve, reject) => {
    const isProforma = missingFields.length > 0;
    const title = isProforma ? 'Proforma Invoice' : 'Tax Invoice';

    const doc = new PDFDocument({
      ...PAGE,
      bufferPages: true,
      info: { Title: `${title} ${invoice.number}`, Subject: invoice.number },
    });

    /** @type {Buffer[]} */
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    masthead(doc, { company, title, invoice });
    statusStamp(doc, invoice);
    parties(doc, { company, tenant, invoice, supply });
    lineItemTable(doc, invoice, company);
    totals(doc, { invoice, tax, supply });
    paymentHistory(doc, invoice);
    if (isProforma) proformaNotice(doc, missingFields);
    notes(doc, { invoice, company });
    footers(doc, invoice, title);

    doc.end();
  });
}

// -----------------------------------------------------------------------------

function masthead(doc, { company, title, invoice }) {
  const top = doc.y;

  doc.fillColor(INK).font('Helvetica-Bold').fontSize(15).text(company.legalName, { width: 320 });

  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
  for (const line of addressLines(company)) doc.text(line, { width: 320 });
  if (company.gstin) doc.text(`GSTIN: ${company.gstin}`, { width: 320 });
  if (company.pan) doc.text(`PAN: ${company.pan}`, { width: 320 });

  const contact = [company.email, company.phone, company.website].filter(Boolean).join('  ·  ');
  if (contact) doc.text(contact, { width: 320 });

  // Right-hand block, drawn from the same top so it does not chase the address.
  const rightX = doc.page.width - doc.page.margins.right - 200;
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(19).text(title.toUpperCase(), rightX, top, {
    width: 200,
    align: 'right',
  });

  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  labelled(doc, rightX, 'Invoice number', invoice.number);
  labelled(doc, rightX, 'Issue date', formatDate(invoice.issuedAt ?? invoice.createdAt));
  if (invoice.dueAt) labelled(doc, rightX, 'Due date', formatDate(invoice.dueAt));
  if (invoice.periodStart && invoice.periodEnd) {
    labelled(
      doc,
      rightX,
      'Billing period',
      `${formatDate(invoice.periodStart)} – ${formatDate(invoice.periodEnd)}`,
    );
  }

  doc.x = doc.page.margins.left;
  doc.y = Math.max(doc.y, top + 96);
  doc.moveDown(0.6);
  rule(doc);
}

function labelled(doc, x, label, value) {
  doc.fillColor(FAINT).fontSize(7.5).text(label.toUpperCase(), x, doc.y, {
    width: 200,
    align: 'right',
    characterSpacing: 0.4,
  });
  doc.fillColor(INK).fontSize(9.5).text(value, x, doc.y, { width: 200, align: 'right' });
  doc.moveDown(0.25);
}

/**
 * PAID / OVERDUE / VOID, stated plainly rather than as a rotated watermark.
 *
 * A watermark across the page is the conventional look and it makes the numbers
 * underneath harder to read — on the one document where the numbers are the
 * whole point.
 */
function statusStamp(doc, invoice) {
  const tone = {
    PAID: { text: 'PAID IN FULL', color: '#047857' },
    PARTIALLY_PAID: { text: 'PARTIALLY PAID', color: '#b45309' },
    OVERDUE: { text: 'OVERDUE', color: '#b91c1c' },
    VOID: { text: 'VOID — NOT PAYABLE', color: '#6b7280' },
    REFUNDED: { text: 'REFUNDED', color: '#6b7280' },
  }[invoice.status];

  if (!tone) return;

  doc.moveDown(0.4);
  doc.fillColor(tone.color).font('Helvetica-Bold').fontSize(10).text(tone.text, { align: 'right' });
  doc.font('Helvetica').fillColor(INK);
}

function parties(doc, { company, tenant, invoice, supply }) {
  doc.moveDown(0.8);
  const top = doc.y;
  const colWidth = (doc.page.width - doc.page.margins.left - doc.page.margins.right - 24) / 2;
  const rightX = doc.page.margins.left + colWidth + 24;

  block(doc, doc.page.margins.left, top, colWidth, 'Billed to', [
    tenant.legalName || tenant.name,
    ...addressLines(tenant),
    tenant.gstin ? `GSTIN: ${tenant.gstin}` : null,
    invoice.tenant?.contactEmail ?? tenant.contactEmail,
  ]);

  const leftEnd = doc.y;
  doc.y = top;

  block(doc, rightX, top, colWidth, 'Place of supply', [
    supply.kind === 'export'
      ? `${tenant.country ?? '—'} (export of service)`
      : `${tenant.state || company.state || '—'}`,
    supply.reason,
    invoice.subscription ? `Billing cycle: ${titleCase(invoice.subscription.billingCycle)}` : null,
  ]);

  doc.x = doc.page.margins.left;
  doc.y = Math.max(leftEnd, doc.y) + 6;
}

function block(doc, x, y, width, label, lines) {
  doc.fillColor(FAINT).font('Helvetica-Bold').fontSize(7.5).text(label.toUpperCase(), x, y, {
    width,
    characterSpacing: 0.5,
  });
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(9.5).fillColor(INK);

  const [first, ...rest] = lines.filter(Boolean);
  if (first) doc.font('Helvetica-Bold').text(first, x, doc.y, { width });
  doc.font('Helvetica').fillColor(MUTED).fontSize(9);
  for (const line of rest) doc.text(line, x, doc.y, { width });
  doc.fillColor(INK);
}

function lineItemTable(doc, invoice, company) {
  doc.moveDown(0.8);
  const left = doc.page.margins.left;
  const rowHeight = 20;

  // Header band.
  const headTop = doc.y;
  doc.rect(left, headTop, tableWidth(), rowHeight).fill(HEAD_BG);
  doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(8);

  let x = left;
  for (const col of COLS) {
    doc.text(col.label.toUpperCase(), x + 6, headTop + 6.5, {
      width: col.width - 12,
      align: col.align,
    });
    x += col.width;
  }

  doc.y = headTop + rowHeight;
  doc.font('Helvetica').fontSize(9).fillColor(INK);

  invoice.lineItems.forEach((line, index) => {
    // Start a new page before a row that would be cut in half.
    if (doc.y + rowHeight > doc.page.height - doc.page.margins.bottom - 40) {
      doc.addPage();
      doc.y = doc.page.margins.top;
    }

    const top = doc.y;
    const cells = {
      index: String(index + 1),
      description: line.description,
      sac: company.sacCode,
      quantity: String(line.quantity ?? 1),
      unit: money(line.unitAmountMinor, invoice.currency),
      amount: money(line.amountMinor, invoice.currency),
    };

    let cx = left;
    let tallest = rowHeight;
    for (const col of COLS) {
      const height = doc.heightOfString(cells[col.key], { width: col.width - 12 });
      tallest = Math.max(tallest, height + 11);
      doc.fillColor(col.key === 'description' ? INK : MUTED).text(cells[col.key], cx + 6, top + 5.5, {
        width: col.width - 12,
        align: col.align,
      });
      cx += col.width;
    }

    doc.y = top + tallest;
    doc
      .moveTo(left, doc.y)
      .lineTo(left + tableWidth(), doc.y)
      .strokeColor(RULE)
      .lineWidth(0.5)
      .stroke();
  });
}

function totals(doc, { invoice, tax, supply }) {
  doc.moveDown(0.9);

  const left = doc.page.margins.left;
  const width = 240;
  const x = left + tableWidth() - width;

  const rows = [
    ['Subtotal', money(invoice.subtotalMinor, invoice.currency)],
    invoice.discountMinor > 0 ? ['Discount', `− ${money(invoice.discountMinor, invoice.currency)}`] : null,
    ['Taxable value', money(taxableOf(invoice), invoice.currency)],
    ...tax.components.map((c) => [
      `${c.label} @ ${formatRatePercent(c.rateBps)}`,
      money(c.amountMinor, invoice.currency),
    ]),
    supply.kind === 'export' ? ['GST', 'Zero-rated (export)'] : null,
  ].filter(Boolean);

  doc.fontSize(9.5);
  for (const [label, value] of rows) {
    doc
      .fillColor(MUTED)
      .font('Helvetica')
      .text(label, x, doc.y, { width: width - 110 });
    doc.fillColor(INK).text(value, x + width - 110, doc.y - doc.currentLineHeight(), {
      width: 110,
      align: 'right',
    });
    doc.moveDown(0.35);
  }

  // Grand total, set apart.
  doc.moveDown(0.15);
  doc
    .moveTo(x, doc.y)
    .lineTo(x + width, doc.y)
    .strokeColor(RULE)
    .lineWidth(1)
    .stroke();
  doc.moveDown(0.45);

  doc.fillColor(INK).font('Helvetica-Bold').fontSize(11.5);
  doc.text('Total', x, doc.y, { width: width - 120 });
  doc.text(money(invoice.totalMinor, invoice.currency), x + width - 120, doc.y - doc.currentLineHeight(), {
    width: 120,
    align: 'right',
  });
  doc.moveDown(0.5);

  // What is actually outstanding — the number a customer is looking for.
  const outstanding = invoice.totalMinor - invoice.amountPaidMinor;
  doc.font('Helvetica').fontSize(9.5).fillColor(MUTED);
  doc.text('Amount paid', x, doc.y, { width: width - 110 });
  doc
    .fillColor(INK)
    .text(
      money(invoice.amountPaidMinor, invoice.currency),
      x + width - 110,
      doc.y - doc.currentLineHeight(),
      {
        width: 110,
        align: 'right',
      },
    );
  doc.moveDown(0.35);

  doc.font('Helvetica-Bold').fillColor(outstanding > 0 ? '#b91c1c' : '#047857');
  doc.text(outstanding > 0 ? 'Balance due' : 'Balance', x, doc.y, { width: width - 110 });
  doc.text(
    money(Math.max(0, outstanding), invoice.currency),
    x + width - 110,
    doc.y - doc.currentLineHeight(),
    {
      width: 110,
      align: 'right',
    },
  );

  doc.x = left;
  doc.moveDown(0.8);
  doc.font('Helvetica').fillColor(INK);

  // Amount in words is conventional on an Indian invoice and settles disputes
  // about a misread decimal.
  doc
    .fontSize(8.5)
    .fillColor(MUTED)
    .text(`Amount in words: ${amountInWords(invoice.totalMinor, invoice.currency)}`, {
      width: tableWidth(),
    });
}

/**
 * Every settled payment, with its gateway reference.
 *
 * The reference is the whole point: when a customer says "I paid this", the
 * conversation is over the moment both sides are looking at the same gateway
 * transaction id.
 */
function paymentHistory(doc, invoice) {
  const settled = (invoice.payments ?? []).filter((p) => p.status === 'SUCCESS');
  if (settled.length === 0) return;

  doc.moveDown(0.9);
  doc.fillColor(FAINT).font('Helvetica-Bold').fontSize(7.5).text('PAYMENTS RECEIVED', {
    characterSpacing: 0.5,
  });
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);

  for (const payment of settled) {
    const reference = payment.gatewayPaymentId ?? payment.gatewayReferenceId ?? payment.gatewayOrderId ?? '—';
    const via = describePaymentSource(payment);

    doc.text(
      `${formatDate(payment.processedAt ?? payment.createdAt)}   ${money(payment.amountMinor, invoice.currency)}   ${via}   ref ${reference}`,
      { width: tableWidth() },
    );
  }

  doc.fillColor(INK);
}

/** `cashfree · upi`, `manual · bank transfer`, `account credit`. */
function describePaymentSource(payment) {
  if (payment.gateway === 'credit') return 'account credit';
  if (payment.gateway === 'manual') return `manual · ${payment.method ?? 'bank transfer'}`;
  return payment.method ? `${payment.gateway} · ${payment.method}` : payment.gateway;
}

function proformaNotice(doc, missingFields) {
  doc.moveDown(0.9);
  const left = doc.page.margins.left;
  const top = doc.y;
  const text =
    `This document is a PROFORMA INVOICE, not a tax invoice. The supplier’s GST details are ` +
    `not configured, so it cannot be used to claim input tax credit. ` +
    `Missing configuration: ${missingFields.join(', ')}.`;

  const height = doc.heightOfString(text, { width: tableWidth() - 20 }) + 16;
  doc.rect(left, top, tableWidth(), height).fillAndStroke('#fef3c7', '#f59e0b');
  doc
    .fillColor('#92400e')
    .font('Helvetica')
    .fontSize(8.5)
    .text(text, left + 10, top + 8, {
      width: tableWidth() - 20,
    });
  doc.y = top + height;
  doc.fillColor(INK);
}

function notes(doc, { invoice, company }) {
  const lines = [invoice.notes, company.footerNote].filter(Boolean);
  if (lines.length === 0) return;

  doc.moveDown(0.9);
  doc.fillColor(FAINT).font('Helvetica-Bold').fontSize(7.5).text('NOTES', { characterSpacing: 0.5 });
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
  for (const line of lines) doc.text(line, { width: tableWidth() });
  doc.fillColor(INK);
}

/**
 * Footers, drawn into the bottom margin of pages that already exist.
 *
 * The trap: pdfkit auto-paginates the moment you write below the bottom margin,
 * so writing a footer *into* that margin adds a blank page — and then the
 * footer loop, iterating a page count captured before, writes the next footer
 * onto the page it just caused. The first version of this produced a one-page
 * invoice followed by three near-blank pages, each holding one line of footer,
 * and the page numbering read "Page 1 of 1" on a four-page document.
 *
 * Zeroing the bottom margin for the duration is the fix: with no margin there
 * is nothing to overflow, so nothing is added.
 */
function footers(doc, invoice, title) {
  const range = doc.bufferedPageRange();

  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);

    const restore = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    const y = doc.page.height - restore + 18;

    doc
      .moveTo(doc.page.margins.left, y - 8)
      .lineTo(doc.page.width - doc.page.margins.right, y - 8)
      .strokeColor(RULE)
      .lineWidth(0.5)
      .stroke();

    doc.fillColor(FAINT).font('Helvetica').fontSize(7.5);
    doc.text(`${title} ${invoice.number}`, doc.page.margins.left, y, { width: 260 });
    doc.text(
      `Page ${i - range.start + 1} of ${range.count}`,
      doc.page.width - doc.page.margins.right - 160,
      y,
      { width: 160, align: 'right' },
    );
    doc.text(
      'This is a computer-generated document and does not require a signature.',
      doc.page.margins.left,
      y + 10,
      { width: tableWidth(), align: 'center' },
    );

    doc.page.margins.bottom = restore;
  }
}

// -----------------------------------------------------------------------------

function tableWidth() {
  return COLS.reduce((sum, col) => sum + col.width, 0);
}

function rule(doc) {
  doc
    .moveTo(doc.page.margins.left, doc.y)
    .lineTo(doc.page.width - doc.page.margins.right, doc.y)
    .strokeColor(RULE)
    .lineWidth(0.5)
    .stroke();
  doc.moveDown(0.4);
}

function taxableOf(invoice) {
  return Math.max(0, invoice.subtotalMinor - invoice.discountMinor);
}

function addressLines(party) {
  return [
    party.addressLine1,
    party.addressLine2,
    [party.city, party.state, party.postalCode].filter(Boolean).join(', '),
    party.country && party.country !== 'IN' ? party.country : null,
  ].filter(Boolean);
}

/**
 * Money, **without the ₹ glyph** — and that is not a style choice.
 *
 * pdfkit's fourteen built-in fonts are WinAnsi-encoded. The rupee sign (U+20B9)
 * was added to Unicode in 2010 and is not in that encoding, so `Intl`'s "₹"
 * silently renders as **¹** — turning every amount on the invoice into
 * "¹39,999.00". It looks like a corrupt file and it is on the one document
 * where the numbers are the entire point.
 *
 * Found by reading a rendered PDF, not by a test: the string the code produces
 * is perfectly correct, and only the glyph lookup inside the font fails.
 *
 * Fixing it properly means embedding a font that carries the glyph — a binary
 * asset in the repository and a licence to track. `Rs.` is the conventional
 * fallback on Indian invoices, needs nothing, and cannot be misread.
 */
function money(minor, currency = 'INR') {
  const amount = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format((minor ?? 0) / 100);

  return currency === 'INR' ? `Rs. ${amount}` : `${currency} ${amount}`;
}

function formatDate(value) {
  return value
    ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—';
}

function formatRatePercent(bps) {
  const percent = bps / 100;
  return `${Number.isInteger(percent) ? percent : percent.toFixed(2)}%`;
}

function titleCase(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * "₹1,17,998.82" → "Rupees One Lakh Seventeen Thousand Nine Hundred Ninety
 * Eight and Eighty Two Paise Only".
 *
 * Indian numbering, not Western: after the first thousand the grouping is in
 * lakhs and crores, so this cannot be the usual English number-speller.
 */
function amountInWords(minor, currency = 'INR') {
  if (currency !== 'INR') {
    return `${currency} ${(minor / 100).toFixed(2)}`;
  }

  const rupees = Math.floor(Math.abs(minor) / 100);
  const paise = Math.abs(minor) % 100;

  const words = [`Rupees ${indianWords(rupees) || 'Zero'}`];
  if (paise > 0) words.push(`and ${indianWords(paise)} Paise`);
  words.push('Only');

  return words.join(' ');
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function underHundred(n) {
  if (n < 20) return ONES[n];
  const tens = TENS[Math.floor(n / 10)];
  const ones = ONES[n % 10];
  return ones ? `${tens} ${ones}` : tens;
}

function underThousand(n) {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const parts = [];
  if (hundreds) parts.push(`${ONES[hundreds]} Hundred`);
  if (rest) parts.push(underHundred(rest));
  return parts.join(' ');
}

function indianWords(n) {
  if (n === 0) return '';
  const parts = [];

  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;

  if (crore) parts.push(`${indianWords(crore)} Crore`);
  if (lakh) parts.push(`${underThousand(lakh)} Lakh`);
  if (thousand) parts.push(`${underThousand(thousand)} Thousand`);
  if (rest) parts.push(underThousand(rest));

  return parts.join(' ');
}

export { amountInWords };
