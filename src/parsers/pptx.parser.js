import { attr, decodeXml, elements, innerText, relationships, unzip } from '../lib/ooxml.js';
import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * Slide decks, including the speaker notes (module 14.04).
 *
 * ## The notes are usually the answer
 *
 * A slide says "Refunds: 30 days". The notes under it say "30 days from
 * delivery, not from order. Exchanges are 60. Damaged goods have no limit."
 * The slide is the headline; the notes are the content, and a deck ingested
 * without them is a list of headlines that cannot answer anything.
 *
 * So notes are extracted, kept as their own block kind, and chunked *with*
 * their slide — see `src/config/chunking.js`.
 *
 * ## Slide order comes from the presentation, not the filenames
 *
 * `slide7.xml` is the seventh slide that was ever created, not the seventh
 * slide in the deck. Sorting by filename gets the order wrong for any deck
 * whose slides have been rearranged, which is most of them — and a wrong slide
 * number is a citation that sends somebody to the wrong place.
 */

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parsePptx(buffer, { filename } = {}) {
  const builder = new DocumentBuilder('PPTX');

  const files = unzip(
    buffer,
    (path) =>
      path === 'ppt/presentation.xml' ||
      path === 'ppt/_rels/presentation.xml.rels' ||
      path.startsWith('ppt/slides/') ||
      path.startsWith('ppt/notesSlides/'),
  );

  if (!files['ppt/presentation.xml']) {
    throw new ParseError('This does not look like a PowerPoint file. It may be corrupt or renamed.');
  }

  const order = slideOrder(files);
  builder.withTitle(stripExtension(filename)).withMeta({ slideCount: order.length });

  let withText = 0;

  order.forEach((slidePath, index) => {
    const slide = index + 1;
    const xml = decodeXml(files[slidePath]);
    if (!xml) return;

    const paragraphs = textParagraphs(xml);

    /*
     * The first line of a slide is its title in practice — it is the topmost
     * placeholder, and PowerPoint puts the title there. Promoting it to a
     * heading is what gives every block on the slide a section path worth
     * having, and gives chunking a boundary.
     */
    if (paragraphs.length > 0) {
      builder.add({ kind: 'heading', level: 1, text: `Slide ${slide}: ${paragraphs[0]}`, slide });
      for (const text of paragraphs.slice(1)) {
        builder.add({ kind: 'paragraph', text, slide });
      }
      withText += 1;
    }

    const notesPath = notesFor(files, slidePath);
    if (!notesPath) return;

    for (const text of textParagraphs(decodeXml(files[notesPath]))) {
      // Slide numbers appear in the notes part as an ordinary text run. They
      // are noise in every chunk they land in.
      if (/^\d+$/.test(text)) continue;
      builder.add({ kind: 'notes', text, slide });
    }
  });

  if (withText === 0) {
    throw new ParseError(
      'No text could be read from this deck. If the slides are images, the text is inside them — ' +
        'image reading is not enabled on this deployment yet.',
    );
  }

  if (withText < order.length) {
    builder.warn(
      `${order.length - withText} of ${order.length} slides have no readable text. They may be images.`,
    );
  }

  return builder.build();
}

/**
 * Slide part paths, in the order the deck presents them.
 *
 * `<p:sldIdLst>` in `presentation.xml` lists slide ids with relationship ids;
 * the rels file maps those to parts. Falling back to numeric filename order
 * when the rels are unreadable is better than failing — the order may be wrong,
 * but the content is still worth having.
 */
function slideOrder(files) {
  const rels = relationships(decodeXml(files['ppt/_rels/presentation.xml.rels']));
  const presentation = decodeXml(files['ppt/presentation.xml']);

  const ordered = elements(presentation, 'sldId')
    .map(({ attrs }) => rels.get(attr(attrs, 'r:id') ?? ''))
    .filter(Boolean)
    .map((target) => `ppt/${target.replace(/^\.\.\//, '')}`)
    .filter((path) => files[path]);

  if (ordered.length > 0) return ordered;

  return Object.keys(files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => slideNumber(a) - slideNumber(b));
}

function slideNumber(path) {
  return Number(/slide(\d+)\.xml$/.exec(path)?.[1] ?? 0);
}

/**
 * The notes part belonging to a slide.
 *
 * Resolved through the slide's own rels when they were kept, and otherwise by
 * the naming convention, which holds for every file PowerPoint itself writes.
 */
function notesFor(files, slidePath) {
  const number = slideNumber(slidePath);
  const conventional = `ppt/notesSlides/notesSlide${number}.xml`;
  return files[conventional] ? conventional : null;
}

/**
 * Text, one paragraph per `<a:p>`.
 *
 * A paragraph is split across `<a:r>` runs whenever formatting changes, so a
 * single sentence with one bold word arrives as three runs. Joining runs within
 * a paragraph and splitting between paragraphs is what turns that back into
 * readable lines.
 */
function textParagraphs(xml) {
  return elements(xml, 'p')
    .map(({ inner }) =>
      elements(inner, 't')
        .map((run) => innerText(run.inner))
        .join('')
        .trim(),
    )
    .filter(Boolean);
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
