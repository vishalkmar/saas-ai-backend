import { describe, expect, it } from 'vitest';

import { estimateTokens, strategyFor } from '../../src/config/chunking.js';
import { attr, cellReference, decodeEntities, elements, unzip } from '../../src/lib/ooxml.js';
import {
  chunkDocument,
  cleanDocument,
  hasParser,
  parseDocument,
  ParseError,
} from '../../src/parsers/index.js';
import { parseDelimited } from '../../src/parsers/tabular.parser.js';
import {
  makeCsv,
  makeDocx,
  makeNotReallyOoxml,
  makePdf,
  makePptx,
  makeText,
  makeXlsx,
} from '../helpers/fixtures.js';

/**
 * Phase 14, module 14.09 — every format, against real files.
 *
 * The fixtures are built in `tests/helpers/fixtures.js` rather than committed,
 * so the input to each test is visible in the test itself. See that file for
 * why.
 *
 * What is asserted, in order of how quietly it fails:
 *
 * 1. **Structure survives.** A heading that arrives as a paragraph is not an
 *    error anywhere — it just silently removes the section path from every
 *    passage beneath it, and nobody notices until retrieval is bad.
 * 2. **Positions are right.** Page and slide numbers are what make a citation
 *    checkable, and a wrong one is worse than none.
 * 3. **Cells stay under their own headers.** A spreadsheet with a gap shifts
 *    every later column if references are not resolved, and produces confident
 *    wrong answers.
 * 4. **Bad files fail with something a customer can act on.**
 */

const textOf = (parsed) => parsed.blocks.map((block) => block.text);
const kinds = (parsed) => parsed.blocks.map((block) => block.kind);

// =============================================================================
//  PDF
// =============================================================================

describe('PDF', () => {
  it('keeps pages apart and reads the text on each', async () => {
    const pdf = await makePdf([
      { heading: 'Refund Policy', lines: ['Customers may return items within 30 days.'] },
      { heading: '2. Exchanges', lines: ['Exchanges are handled by support.'] },
    ]);

    const parsed = await parseDocument('PDF', pdf, { filename: 'refunds.pdf' });

    expect(parsed.meta.pageCount).toBe(2);
    // The page number is the whole reason not to merge them: it is what makes
    // an answer checkable against the customer's own document.
    expect(parsed.blocks.find((b) => b.text.includes('30 days')).page).toBe(1);
    expect(parsed.blocks.find((b) => b.text.includes('support')).page).toBe(2);
  });

  it('rebuilds a wrapped sentence into one block', async () => {
    const sentence =
      'This sentence is deliberately long enough that the renderer must wrap it across more than ' +
      'one line of output, which is exactly the case that produces fragments.';

    const parsed = await parseDocument('PDF', await makePdf([{ lines: [sentence] }]), {
      filename: 'wrapped.pdf',
    });

    // Extraction gives one string per rendered line. Left that way, every chunk
    // boundary falls at a line break and passages retrieve terribly.
    expect(parsed.blocks.some((block) => block.text.includes('one line of output, which is'))).toBe(true);
  });

  it('recognises a heading and hangs the following text under it', async () => {
    const pdf = await makePdf([
      { heading: 'Shipping and Delivery', lines: ['Orders ship within two working days.'] },
    ]);

    const parsed = await parseDocument('PDF', pdf, { filename: 'shipping.pdf' });

    expect(parsed.blocks[0]).toMatchObject({ kind: 'heading', text: 'Shipping and Delivery' });
    expect(parsed.blocks[1].section).toBe('Shipping and Delivery');
  });

  it('reads a numbered heading as a heading, not as a list item', async () => {
    // `2. Exchanges` and `2. Fill in the form and post it.` are the same
    // pattern. Getting this backwards files the whole outline as bullets and
    // leaves every passage without a section.
    const parsed = await parseDocument('PDF', await makePdf([{ heading: '3.1 Damaged goods' }]), {
      filename: 'x.pdf',
    });

    expect(parsed.blocks[0]).toMatchObject({ kind: 'heading', level: 2 });
  });

  it('refuses a PDF with no text, and says why rather than ingesting nothing', async () => {
    // A scan is a picture of a page. Accepting it as an empty document would
    // tell the customer their file is ready when the agent learned nothing.
    const empty = await makePdf([{ lines: [] }]);

    await expect(parseDocument('PDF', empty, { filename: 'scan.pdf' })).rejects.toThrow(/scan|photograph/i);
  });

  it('refuses something that is not a PDF at all', async () => {
    await expect(parseDocument('PDF', Buffer.from('just text'), { filename: 'x.pdf' })).rejects.toThrow(
      ParseError,
    );
  });
});

// =============================================================================
//  DOCX
// =============================================================================

describe('DOCX', () => {
  const handbook = () =>
    makeDocx([
      { kind: 'heading', level: 1, text: 'Employee Handbook' },
      { kind: 'paragraph', text: 'This handbook explains how we work.' },
      { kind: 'heading', level: 2, text: 'Leave' },
      { kind: 'list', text: 'Annual leave is 24 days.' },
      {
        kind: 'table',
        rows: [
          ['Type', 'Days'],
          ['Annual', '24'],
          ['Sick', '12'],
        ],
      },
    ]);

  it('preserves heading levels and builds a section path from them', async () => {
    const parsed = await parseDocument('DOCX', handbook(), { filename: 'handbook-v3-FINAL.docx' });

    expect(parsed.blocks[0]).toMatchObject({ kind: 'heading', level: 1 });
    expect(parsed.blocks[2]).toMatchObject({ kind: 'heading', level: 2, text: 'Leave' });
    // The whole path, not just the nearest heading: "Leave" alone is useless as
    // a citation.
    expect(parsed.blocks[3].section).toBe('Employee Handbook › Leave');
  });

  it('takes its title from the document rather than the filename', async () => {
    const parsed = await parseDocument('DOCX', handbook(), { filename: 'handbook-v3-FINAL.docx' });
    expect(parsed.title).toBe('Employee Handbook');
  });

  it('keeps a bullet as a list item', async () => {
    const parsed = await parseDocument('DOCX', handbook(), { filename: 'h.docx' });
    expect(kinds(parsed)).toContain('list_item');
  });

  it('keeps each table row separate rather than running them together', async () => {
    const parsed = await parseDocument('DOCX', handbook(), { filename: 'h.docx' });
    const rows = parsed.blocks.filter((block) => block.kind === 'table_row');

    // Without a row boundary every cell in the table lands in one block, and
    // "Annual 24 Sick 12" answers nothing.
    expect(rows.map((row) => row.text)).toEqual(['Type | Days', 'Annual | 24', 'Sick | 12']);
  });

  it('refuses a file that is not a Word document', async () => {
    await expect(parseDocument('DOCX', Buffer.from('nope'), { filename: 'x.docx' })).rejects.toThrow(
      ParseError,
    );
  });
});

// =============================================================================
//  XLSX and CSV
// =============================================================================

describe('spreadsheets', () => {
  const pricing = () =>
    makeXlsx([
      {
        name: 'Pricing',
        rows: [
          ['Plan', 'Price', 'Seats'],
          ['Starter', 999, 3],
          // A gap. Excel omits the cell entirely, which shifts every later
          // column left unless references are resolved.
          ['Growth', 2999, null],
          ['Enterprise', 9999, 25],
        ],
      },
      {
        name: 'Regions',
        rows: [
          ['Region', 'Manager'],
          ['West', 'Asha'],
        ],
      },
    ]);

  it('labels every row with its own header', async () => {
    const parsed = await parseDocument('XLSX', pricing(), { filename: 'plans.xlsx' });

    // Retrieve "what does Enterprise cost" and get a row that says so, rather
    // than `9999 | 25` from a chunk that never mentions a plan.
    expect(textOf(parsed)).toContain('Plan: Enterprise | Price: 9999 | Seats: 25');
  });

  it('does not shift columns when a cell is empty', async () => {
    const parsed = await parseDocument('XLSX', pricing(), { filename: 'plans.xlsx' });

    // The dangerous failure: `Seats: 2999`. Confident, plausible, and wrong.
    expect(textOf(parsed)).toContain('Plan: Growth | Price: 2999');
    expect(textOf(parsed).some((text) => text.includes('Seats: 2999'))).toBe(false);
  });

  it('records which sheet each row came from', async () => {
    const parsed = await parseDocument('XLSX', pricing(), { filename: 'plans.xlsx' });
    const west = parsed.blocks.find((block) => block.text.includes('Asha'));

    expect(west.sheet).toBe('Regions');
    expect(west.row).toBe(2);
  });

  it('reads shared strings through the indirection Excel actually uses', async () => {
    const parsed = await parseDocument('XLSX', pricing(), { filename: 'plans.xlsx' });
    // Every string in a real workbook lives in a shared table, not in the cell.
    expect(parsed.meta.sheetNames).toEqual(['Pricing', 'Regions']);
  });

  it('refuses a zip that is not a workbook', async () => {
    await expect(parseDocument('XLSX', makeNotReallyOoxml(), { filename: 'x.xlsx' })).rejects.toThrow(
      /Excel workbook/i,
    );
  });
});

describe('CSV', () => {
  it('keeps a quoted comma inside its field', async () => {
    const csv = makeCsv([
      ['City', 'Country'],
      ['Mumbai, Maharashtra', 'India'],
    ]);

    const parsed = await parseDocument('CSV', csv, { filename: 'cities.csv' });

    // Splitting on the delimiter puts every field after this one under the
    // wrong header, for the rest of the file.
    expect(textOf(parsed)).toContain('City: Mumbai, Maharashtra | Country: India');
  });

  it('handles a doubled quote and an embedded newline', () => {
    const rows = parseDelimited('name,note\n"O""Brien","line one\nline two"\n');

    expect(rows[1][0]).toBe('O"Brien');
    expect(rows[1][1]).toBe('line one\nline two');
  });

  it('reads a semicolon-separated export from a European Excel', async () => {
    // The default separator in every European Excel locale. Read as commas,
    // the whole file is one column of nonsense.
    const parsed = await parseDocument('CSV', Buffer.from('Plan;Price\nStarter;999\n'), {
      filename: 'plans.csv',
    });

    expect(parsed.meta.delimiter).toBe(';');
    expect(textOf(parsed)).toContain('Plan: Starter | Price: 999');
  });

  it('does not invent a header when the file starts with data', async () => {
    const parsed = await parseDocument(
      'CSV',
      makeCsv([
        [1, 2, 3],
        [4, 5, 6],
      ]),
      { filename: 'n.csv' },
    );

    // Otherwise every row is labelled with a number: `1: 4 | 2: 5`.
    expect(textOf(parsed)).toEqual(['1 | 2 | 3', '4 | 5 | 6']);
  });

  it('refuses an empty file', async () => {
    await expect(parseDocument('CSV', Buffer.from('   '), { filename: 'x.csv' })).rejects.toThrow(ParseError);
  });
});

// =============================================================================
//  PPTX
// =============================================================================

describe('PPTX', () => {
  const deck = (options) =>
    makePptx(
      [
        { title: 'Q3 Review', bullets: ['Revenue up 12%'], notes: 'Churn is the real story.' },
        { title: 'Churn', bullets: ['4.2% monthly'], notes: 'Driven entirely by the Starter plan.' },
      ],
      options,
    );

  it('extracts the speaker notes, which are usually where the content is', async () => {
    const parsed = await parseDocument('PPTX', deck(), { filename: 'q3.pptx' });

    const notes = parsed.blocks.filter((block) => block.kind === 'notes');
    expect(notes.map((block) => block.text)).toEqual([
      'Churn is the real story.',
      'Driven entirely by the Starter plan.',
    ]);
  });

  it('numbers slides by the deck’s own order, not by filename', async () => {
    // `slide7.xml` is the seventh slide ever created, not the seventh shown.
    // Sorting by filename gets it wrong for any deck ever rearranged.
    const parsed = await parseDocument('PPTX', deck({ shuffleParts: true }), { filename: 'q3.pptx' });

    expect(parsed.blocks[0].text).toBe('Slide 1: Q3 Review');
    expect(parsed.blocks[0].slide).toBe(1);
    expect(parsed.blocks.find((b) => b.text.includes('Churn')).slide).toBe(1);
    expect(parsed.blocks.find((b) => b.text === '4.2% monthly').slide).toBe(2);
  });

  it('drops the slide number that PowerPoint writes into the notes part', async () => {
    const parsed = await parseDocument('PPTX', deck(), { filename: 'q3.pptx' });
    expect(parsed.blocks.filter((block) => /^\d+$/.test(block.text))).toHaveLength(0);
  });

  it('refuses a zip that is not a deck', async () => {
    await expect(parseDocument('PPTX', makeNotReallyOoxml(), { filename: 'x.pptx' })).rejects.toThrow(
      /PowerPoint/i,
    );
  });
});

// =============================================================================
//  Text and Markdown
// =============================================================================

describe('text and Markdown', () => {
  it('reads Markdown structure without converting it to HTML first', async () => {
    const md = makeText('# Guide\n\nIntro text.\n\n## Setup\n\n- Install it\n- Run it\n');
    const parsed = await parseDocument('RAW_TEXT', md, { filename: 'guide.md' });

    expect(kinds(parsed)).toEqual(['heading', 'paragraph', 'heading', 'list_item', 'list_item']);
    expect(parsed.blocks.at(-1).section).toBe('Guide › Setup');
  });

  it('does not treat a comment inside a code fence as a heading', async () => {
    const md = makeText('# Guide\n\n```\n# rm -rf /\n```\n\nAfter.\n');
    const parsed = await parseDocument('RAW_TEXT', md, { filename: 'guide.md' });

    // A false heading here drops a section boundary into the middle of an
    // example, and every passage after it is filed under `# rm -rf /`.
    expect(parsed.blocks.filter((block) => block.kind === 'heading')).toHaveLength(1);
  });

  it('joins the lines of a wrapped paragraph', async () => {
    const parsed = await parseDocument('RAW_TEXT', makeText('one\ntwo\n\nthree\n'), { filename: 'a.txt' });
    expect(textOf(parsed)).toEqual(['one two', 'three']);
  });

  it('refuses a binary file that has been renamed to .txt', async () => {
    const binary = Buffer.from(Array.from({ length: 400 }, () => 0xff));
    await expect(parseDocument('RAW_TEXT', binary, { filename: 'x.txt' })).rejects.toThrow(/UTF-8|text/i);
  });
});

// =============================================================================
//  Cleaning
// =============================================================================

describe('content cleaning', () => {
  /*
   * The body text differs in words, not only in a number.
   *
   * That is not decoration. The fingerprint flattens digits so that "Page 3 of
   * 90" and "Page 4 of 90" match, which means bodies that differ *only* by a
   * number also match — and a fixture written that way tests the safety valve
   * instead of the detection it claims to test.
   */
  const BODIES = [
    'Refunds are issued to the original payment method.',
    'Exchanges require the original packaging.',
    'Damaged goods may be returned at any time.',
    'Gift purchases can be returned by the recipient.',
    'Sale items are final and cannot be returned.',
    'Shipping costs are refunded only for our errors.',
    'Store credit never expires.',
    'Warranty claims are handled by the manufacturer.',
  ];

  const pageBlocks = (count, line) =>
    Array.from({ length: count }, (_, i) => [
      { kind: 'heading', level: 1, text: `${i + 1}. Section ${i + 1}`, page: i + 1 },
      { kind: 'paragraph', text: BODIES[i % BODIES.length], page: i + 1 },
      { kind: 'paragraph', text: line, page: i + 1 },
      { kind: 'paragraph', text: `${i + 1}`, page: i + 1 },
    ]).flat();

  const doc = (blocks) => ({ type: 'PDF', title: null, blocks, meta: {}, warnings: [] });

  it('removes a footer that appears on most pages', async () => {
    const cleaned = cleanDocument(doc(pageBlocks(6, 'Acme Corporation — Confidential')));

    expect(textOf(cleaned)).not.toContain('Acme Corporation — Confidential');
    expect(textOf(cleaned)).toContain('Damaged goods may be returned at any time.');
  });

  it('removes bare page numbers', async () => {
    const cleaned = cleanDocument(doc(pageBlocks(6, 'Acme Corporation — Confidential')));
    expect(cleaned.blocks.filter((block) => /^\d+$/.test(block.text))).toHaveLength(0);
  });

  it('keeps a numbered outline that only differs by its number', async () => {
    /*
     * The trap: flattening digits makes "2. Section 2" and "3. Section 3" the
     * same fingerprint, so the entire outline looks like a running header and
     * is deleted — leaving section paths that point at headings no longer in
     * the document.
     */
    const cleaned = cleanDocument(doc(pageBlocks(6, 'Acme Corporation — Confidential')));
    expect(textOf(cleaned)).toContain('4. Section 4');
  });

  it('still removes a running header that is a heading repeated verbatim', async () => {
    const blocks = Array.from({ length: 6 }, (_, i) => [
      { kind: 'heading', level: 1, text: 'Employee Handbook', page: i + 1 },
      { kind: 'paragraph', text: BODIES[i], page: i + 1 },
    ]).flat();

    expect(textOf(cleanDocument(doc(blocks)))).not.toContain('Employee Handbook');
  });

  it('leaves a short document alone', async () => {
    // Three pages that share a line prove nothing; a memo can repeat itself.
    const cleaned = cleanDocument(doc(pageBlocks(3, 'Acme Corporation — Confidential')));
    expect(textOf(cleaned)).toContain('Acme Corporation — Confidential');
  });

  it('refuses to gut a document that mostly repeats itself', async () => {
    const blocks = Array.from({ length: 8 }, (_, i) => [
      { kind: 'paragraph', text: 'Agenda', page: i + 1 },
      { kind: 'paragraph', text: 'Discussion', page: i + 1 },
    ]).flat();

    const cleaned = cleanDocument(doc(blocks));

    // Half-emptying somebody's document silently is far worse than leaving a
    // footer in it.
    expect(cleaned.blocks).toHaveLength(blocks.length);
    expect(cleaned.warnings.join(' ')).toMatch(/repeats itself/i);
  });
});

// =============================================================================
//  Chunking
// =============================================================================

describe('chunking', () => {
  it('gives a spreadsheet one chunk per sheet, headings included', async () => {
    const parsed = await parseDocument(
      'XLSX',
      makeXlsx([
        {
          name: 'Pricing',
          rows: [
            ['Plan', 'Price'],
            ['Starter', 999],
          ],
        },
        { name: 'Regions', rows: [['Region'], ['West']] },
      ]),
      { filename: 'x.xlsx' },
    );

    const chunks = chunkDocument(parsed);

    // Rows from two sheets in one passage describe two different things.
    expect(chunks).toHaveLength(2);
    expect(chunks[0].content).toContain('Pricing');
    expect(chunks[0].content).not.toContain('Region');
  });

  it('gives a deck one chunk per slide, with the notes attached', async () => {
    const parsed = await parseDocument(
      'PPTX',
      makePptx([
        { title: 'One', bullets: ['a'], notes: 'note one' },
        { title: 'Two', bullets: ['b'], notes: 'note two' },
      ]),
      { filename: 'd.pptx' },
    );

    const chunks = chunkDocument(parsed);

    expect(chunks).toHaveLength(2);
    expect(chunks[0].content).toContain('Speaker notes: note one');
    expect(chunks[0].content).not.toContain('note two');
    expect(chunks[0].metadata.slide).toBe(1);
  });

  it('repeats the section path at the top of a prose chunk', async () => {
    const parsed = await parseDocument(
      'DOCX',
      makeDocx([
        { kind: 'heading', level: 1, text: 'Refunds' },
        { kind: 'heading', level: 2, text: 'Exceptions' },
        { kind: 'paragraph', text: 'Damaged goods have no time limit.' },
      ]),
      { filename: 'r.docx' },
    );

    const chunk = chunkDocument(parsed).find((c) => c.content.includes('Damaged goods'));

    // "within 30 days" means nothing on its own. A passage that says where it
    // sits in the document is one somebody can check.
    expect(chunk.section).toBe('Refunds › Exceptions');
  });

  it('never splits a row in half', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => [`Item ${i}`, `Value ${i}`]);
    const parsed = await parseDocument('CSV', makeCsv([['Name', 'Value'], ...rows]), {
      filename: 'big.csv',
    });

    for (const chunk of chunkDocument(parsed)) {
      for (const line of chunk.content.split('\n')) {
        // Every line is either empty, a heading, or a complete labelled row.
        if (!line || line.startsWith('#') || line.startsWith('[')) continue;
        expect(line).toMatch(/^(Name \| Value|Name: Item \d+ \| Value: Value \d+)$/);
      }
    }
  });

  it('splits a block that is longer than the whole budget, on sentence ends', async () => {
    const long = Array.from({ length: 200 }, (_, i) => `Sentence number ${i} says something.`).join(' ');
    const parsed = await parseDocument('RAW_TEXT', makeText(long), { filename: 'long.txt' });

    const chunks = chunkDocument(parsed);
    const strategy = strategyFor('RAW_TEXT');

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.content.length).toBeLessThanOrEqual(strategy.maxChars + 200);
  });

  it('hashes the content, so an unchanged passage is recognised on re-ingest', async () => {
    const build = async () =>
      chunkDocument(
        await parseDocument('RAW_TEXT', makeText('# Title\n\nSome stable content here.\n'), {
          filename: 't.md',
        }),
      );

    const [first, second] = [await build(), await build()];

    // This is what makes re-running a large document cheap rather than a full
    // re-index.
    expect(first[0].contentHash).toBe(second[0].contentHash);
    expect(first[0].contentHash).toHaveLength(64);
  });

  it('estimates tokens without pretending to be a tokeniser', () => {
    expect(estimateTokens('a'.repeat(400))).toBe(100);
    expect(estimateTokens('')).toBe(0);
  });
});

// =============================================================================
//  The OOXML reader itself
// =============================================================================

describe('ooxml', () => {
  it('reads an attribute without confusing `id` and `r:id`', () => {
    const attrs = ' id="256" r:id="rId1"';

    // The bug this exists to prevent: `attr(attrs, 'id')` matching `r:id` — or
    // the reverse — which numbers every slide in a deck by creation order.
    expect(attr(attrs, 'id')).toBe('256');
    expect(attr(attrs, 'r:id')).toBe('rId1');
  });

  it('matches the close tag of a nested element, not the first one it sees', () => {
    const xml = '<a:p>outer<a:p>inner</a:p>tail</a:p>';
    expect(elements(xml, 'p')[0].inner).toBe('outer<a:p>inner</a:p>tail');
  });

  it('reports a self-closing element rather than skipping it', () => {
    // An empty cell still occupies a column.
    expect(elements('<c r="A1"/><c r="B1"><v>2</v></c>', 'c')).toHaveLength(2);
  });

  it('resolves spreadsheet cell references', () => {
    expect(cellReference('A1')).toEqual({ column: 1, row: 1 });
    expect(cellReference('Z9')).toEqual({ column: 26, row: 9 });
    expect(cellReference('AB12')).toEqual({ column: 28, row: 12 });
    expect(cellReference('nonsense')).toBeNull();
  });

  it('decodes the entities OOXML actually uses', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &#65; &#x42;')).toBe('a & b <c> A B');
  });

  it('refuses a file that is not a zip', () => {
    expect(() => unzip(Buffer.from('not a zip'))).toThrow(/not a readable Office document/i);
  });
});

// =============================================================================
//  Unsupported formats
// =============================================================================

describe('formats this phase does not read', () => {
  it('has a parser for every type a customer can upload', async () => {
    /*
     * The boundary moved with each phase — documents in 14, media in 15, the
     * web in 16 — and it has now reached the end of the list. Rather than
     * delete this test, it asserts the invariant that replaced it: anything
     * `upload-types.js` will accept, `parseDocument` can read.
     *
     * Without it, adding an extension to the catalog and forgetting the parser
     * produces an upload that succeeds and then dies in the pipeline.
     */
    const { uploadCatalog } = await import('../../src/config/upload-types.js');

    for (const { type } of uploadCatalog()) {
      expect(hasParser(type), `${type} has no parser`).toBe(true);
    }
  });

  it('keeps a crawl out of the registry, because a crawl is not a buffer', () => {
    // `WEBPAGE` is handled by the crawler before it reaches here. Listing it
    // with a parser that ignored its buffer would be a lie about what the
    // registry means.
    expect(hasParser('WEBPAGE')).toBe(false);
    expect(hasParser('HTML_SNIPPET')).toBe(true);
  });

  it('still names an unknown type rather than failing generically', async () => {
    await expect(parseDocument('SOMETHING_NEW', Buffer.from('x'), {})).rejects.toThrow(/cannot be read yet/i);
  });

  it('treats a parse failure as permanent, so it is not retried three times', async () => {
    // A corrupt file is still corrupt in four minutes; retrying burns the
    // attempts a transient failure actually needs.
    await expect(parseDocument('DOCX', Buffer.from('nope'), {})).rejects.toMatchObject({
      permanent: true,
    });
  });

  it('refuses an empty buffer before reaching any parser', async () => {
    await expect(parseDocument('PDF', Buffer.alloc(0), {})).rejects.toThrow(/empty/i);
  });
});
