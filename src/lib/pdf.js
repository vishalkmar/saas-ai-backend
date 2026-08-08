import PDFDocument from 'pdfkit';

/**
 * Contract PDF rendering.
 *
 * Deliberately not a headless browser. Puppeteer would render arbitrary HTML,
 * but it pulls ~300 MB of Chromium into every deploy and turns document
 * generation into a process-spawning operation — a heavy price for documents
 * whose layout is a title, some headings, some paragraphs, a pricing table and
 * a signature block.
 *
 * The trade-off is that templates use a **restricted markdown subset**, which
 * is documented in docs/contracts.md and validated when a template is saved:
 *
 *   # H1   ## H2   ### H3
 *   plain paragraphs, blank-line separated
 *   - bullet lists
 *   **bold** inline
 *   {{variables}} substituted before rendering
 *   {{PRICING_TABLE}} replaced by the structured pricing block
 *
 * Anything else is rendered as literal text rather than silently dropped, so a
 * template author sees their mistake in the output instead of losing a clause.
 */

const PAGE = { size: 'A4', margins: { top: 64, bottom: 72, left: 64, right: 64 } };
const INK = '#1f2430';
const MUTED = '#6b7280';
const RULE = '#d8dbe2';

/**
 * @param {object} params
 * @param {string} params.title
 * @param {string} params.number       contract number, printed in the footer
 * @param {string} params.body         rendered markdown subset
 * @param {Array<{label: string, value: string, note?: string}>} [params.pricing]
 * @param {object} [params.signature]  present once signed
 * @returns {Promise<Buffer>}
 */
export function renderContractPdf({ title, number, body, pricing = [], signature = null, meta = {} }) {
  return new Promise((resolve, reject) => {
    // `bufferPages` keeps every page in memory until `end()`, which is what
    // lets the footer print "Page 2 of 5" — the total is not known until the
    // body has finished flowing.
    const doc = new PDFDocument({
      ...PAGE,
      bufferPages: true,
      info: { Title: title, Subject: number },
    });

    /** @type {Buffer[]} */
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    header(doc, title, number, meta);
    markdown(doc, body);
    if (pricing.length > 0) pricingTable(doc, pricing);
    signatureBlock(doc, signature);
    footers(doc, number);

    doc.end();
  });
}

function header(doc, title, number, meta) {
  doc.fillColor(MUTED).fontSize(9).font('Helvetica').text(number, { align: 'right' });
  doc.moveDown(1.2);

  doc.fillColor(INK).fontSize(20).font('Helvetica-Bold').text(title);
  doc.moveDown(0.4);

  const line = [
    meta.customerName ? `Customer: ${meta.customerName}` : null,
    meta.planName ? `Plan: ${meta.planName}` : null,
    meta.issuedOn ? `Issued: ${meta.issuedOn}` : null,
  ]
    .filter(Boolean)
    .join('   ·   ');

  if (line) doc.fillColor(MUTED).fontSize(9.5).font('Helvetica').text(line);

  doc.moveDown(0.8);
  rule(doc);
  doc.moveDown(0.8);
}

/** Render the restricted markdown subset. */
function markdown(doc, source) {
  const blocks = String(source ?? '').split(/\n{2,}/);

  for (const block of blocks) {
    const text = block.trim();
    if (!text) continue;

    if (text.startsWith('### ')) {
      heading(doc, text.slice(4), 11.5, 0.5);
    } else if (text.startsWith('## ')) {
      heading(doc, text.slice(3), 13, 0.7);
    } else if (text.startsWith('# ')) {
      heading(doc, text.slice(2), 15.5, 0.9);
    } else if (/^[-*]\s/m.test(text)) {
      const items = text
        .split('\n')
        .map((line) => line.replace(/^[-*]\s+/, '').trim())
        .filter(Boolean);

      doc.fillColor(INK).fontSize(10.5).font('Helvetica');
      for (const item of items) {
        inline(doc, `•  ${item}`, { indent: 12, paragraphGap: 3 });
      }
      doc.moveDown(0.5);
    } else {
      doc.fillColor(INK).fontSize(10.5).font('Helvetica');
      inline(doc, text.replace(/\n/g, ' '), { align: 'justify', paragraphGap: 8, lineGap: 1.5 });
    }
  }
}

function heading(doc, text, size, gap) {
  doc.moveDown(gap);
  doc.fillColor(INK).fontSize(size).font('Helvetica-Bold').text(text);
  doc.moveDown(0.35);
}

/**
 * `**bold**` inside a paragraph.
 *
 * pdfkit has no rich-text runs, so the paragraph is split on the markers and
 * emitted as continued fragments — `continued: true` keeps them on one flowing
 * line instead of starting a new one per fragment.
 */
function inline(doc, text, options = {}) {
  const parts = String(text)
    .split(/(\*\*[^*]+\*\*)/g)
    .filter(Boolean);

  if (parts.length === 1) {
    doc.text(parts[0], options);
    return;
  }

  parts.forEach((part, index) => {
    const bold = part.startsWith('**') && part.endsWith('**');
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica');
    doc.text(bold ? part.slice(2, -2) : part, {
      ...options,
      continued: index < parts.length - 1,
    });
  });

  doc.font('Helvetica');
}

function pricingTable(doc, rows) {
  doc.moveDown(0.8);
  heading(doc, 'Commercial terms', 13, 0);

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const valueX = left + width * 0.62;

  for (const row of rows) {
    // Start a new page rather than let a row straddle the footer.
    if (doc.y > doc.page.height - doc.page.margins.bottom - 60) doc.addPage();

    const y = doc.y;
    doc
      .fillColor(INK)
      .fontSize(10.5)
      .font('Helvetica')
      .text(row.label, left, y, {
        width: width * 0.6,
      });
    doc.font('Helvetica-Bold').text(row.value, valueX, y, {
      width: width - (valueX - left),
      align: 'right',
    });

    if (row.note) {
      doc
        .fillColor(MUTED)
        .fontSize(9)
        .font('Helvetica')
        .text(row.note, left, doc.y, {
          width: width * 0.6,
        });
    }

    doc.moveDown(0.35);
    rule(doc, RULE);
    doc.moveDown(0.35);
  }

  doc.moveDown(0.6);
}

function signatureBlock(doc, signature) {
  if (doc.y > doc.page.height - doc.page.margins.bottom - 150) doc.addPage();

  doc.moveDown(1.2);
  rule(doc);
  doc.moveDown(0.8);

  if (!signature) {
    doc.fillColor(MUTED).fontSize(9.5).font('Helvetica-Oblique').text('Awaiting signature.');
    doc.moveDown(1.4);

    const left = doc.page.margins.left;
    const width = (doc.page.width - left - doc.page.margins.right - 40) / 2;

    const y = doc.y + 26;
    doc
      .strokeColor(RULE)
      .moveTo(left, y)
      .lineTo(left + width, y)
      .stroke();
    doc
      .strokeColor(RULE)
      .moveTo(left + width + 40, y)
      .lineTo(left + width * 2 + 40, y)
      .stroke();

    doc.fillColor(MUTED).fontSize(8.5).font('Helvetica');
    doc.text('Signature', left, y + 6, { width });
    doc.text('Date', left + width + 40, y + 6, { width });
    return;
  }

  doc.fillColor(INK).fontSize(11).font('Helvetica-Bold').text('Signed');
  doc.moveDown(0.4);

  doc.fontSize(10).font('Helvetica').fillColor(INK);
  doc.text(signature.name);
  doc.fillColor(MUTED).fontSize(9);
  if (signature.email) doc.text(signature.email);
  doc.text(`Signed at ${signature.signedAt}`);

  // The evidence trail. A typed-name e-signature is only meaningful if what was
  // agreed, by whom, from where and when are all recorded together.
  if (signature.ipAddress) doc.text(`IP address: ${signature.ipAddress}`);
  if (signature.method) doc.text(`Method: ${signature.method}`);
}

function rule(doc, color = RULE) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  doc.strokeColor(color).lineWidth(0.75).moveTo(left, doc.y).lineTo(right, doc.y).stroke();
}

/**
 * Page numbers, written after the body so the total is known.
 * `bufferPages` is not enabled, so this walks the pages pdfkit already holds.
 */
function footers(doc, number) {
  const range = doc.bufferedPageRange();
  const total = range.count;

  for (let i = range.start; i < range.start + total; i += 1) {
    doc.switchToPage(i);
    const y = doc.page.height - doc.page.margins.bottom + 24;

    doc
      .fillColor(MUTED)
      .fontSize(8)
      .font('Helvetica')
      .text(`${number}`, doc.page.margins.left, y, { lineBreak: false })
      .text(`Page ${i - range.start + 1} of ${total}`, doc.page.margins.left, y, {
        width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
        align: 'right',
        lineBreak: false,
      });
  }
}
