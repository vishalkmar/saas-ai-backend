import { unzipSync } from 'fflate';

/**
 * The parts of Office Open XML this product actually needs.
 *
 * `.xlsx` and `.pptx` are zip archives of XML. Reading the handful of parts we
 * care about is a few hundred lines; the maintained libraries that do it for us
 * are either enormous (they also *write* files, handle styles, formulas and
 * charts) or carry advisories from transitive dependencies we would then own.
 *
 * `.docx` is the same format but is handled by `mammoth`, which earns its place
 * by mapping Word's named styles onto heading levels — the one thing here that
 * is genuinely hard and genuinely worth it.
 *
 * ## Decompression bombs
 *
 * A 2MB zip can expand to several gigabytes. The upload limit is on the
 * *compressed* file, so without a check here a customer — or somebody who
 * compromised a customer's account — can exhaust the worker's memory with a
 * file that passed every earlier gate. The declared uncompressed size is read
 * from the archive's own directory before anything is inflated.
 *
 * A declared size can lie, so the total is checked again against what was
 * actually produced.
 */

/** Generous for a real document, ruinous for a bomb. */
const MAX_INFLATED_BYTES = 400 * 1024 * 1024;
const MAX_ENTRIES = 5_000;

export class OoxmlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OoxmlError';
    // The message describes the customer's file, so it is kept rather than
    // replaced with a generic one by the parser wrapper.
    this.expose = true;
    // Corrupt is corrupt. Retrying a file that is not a zip produces the same
    // answer three times and burns the attempts a transient failure needs.
    this.permanent = true;
  }
}

/**
 * Inflate the archive, keeping only the parts a `wanted` predicate accepts.
 *
 * @param {Buffer|Uint8Array} buffer
 * @param {(path: string) => boolean} [wanted]
 * @returns {Record<string, Uint8Array>}
 */
export function unzip(buffer, wanted = () => true) {
  let declared = 0;
  let entries = 0;

  let files;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter(file) {
        entries += 1;
        if (entries > MAX_ENTRIES) {
          throw new OoxmlError('This file contains far more parts than a document should.');
        }

        if (!wanted(file.name)) return false;

        declared += file.originalSize ?? 0;
        if (declared > MAX_INFLATED_BYTES) {
          throw new OoxmlError('This file expands to more data than we are willing to read.');
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof OoxmlError) throw error;
    throw new OoxmlError('This file is not a readable Office document. It may be corrupt.');
  }

  // The directory's sizes are a claim by the file about itself. This is what
  // was actually produced.
  const actual = Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0);
  if (actual > MAX_INFLATED_BYTES) {
    throw new OoxmlError('This file expands to more data than we are willing to read.');
  }

  return files;
}

const decoder = new TextDecoder('utf-8');

/** @param {Uint8Array|undefined} bytes */
export function decodeXml(bytes) {
  return bytes ? decoder.decode(bytes) : '';
}

/**
 * Every occurrence of one element, as raw inner XML.
 *
 * Deliberately a scanner and not an XML parser. The alternative is a full DOM
 * over a 40MB spreadsheet, which is both slower and more memory than reading
 * the text out of it needs — and an XML parser brings entity expansion with it,
 * which is its own well-known way to be attacked by a document.
 *
 * @param {string} xml
 * @param {string} tag  local name, without namespace prefix
 * @returns {Array<{ attrs: string, inner: string }>}
 */
export function elements(xml, tag) {
  const out = [];
  // `(?:\w+:)?` so `<a:t>` and `<t>` both match — namespace prefixes vary
  // between producers of the same format.
  // Security phase: attributes stop at the next `<` (`[^<]`) instead of running
  // on to the end of the file. With `[^>]`, every unclosed `<row ` rescanned the
  // rest of the document — a 1.4 KB spreadsheet cost 38 s of CPU.
  const open = new RegExp(`<(?:\\w+:)?${tag}(\\s[^<]*?)?(/)?>`, 'g');

  let match = open.exec(xml);
  while (match) {
    if (match[2]) {
      // Self-closing: `<c r="A1"/>`, an empty cell. It still occupies a column,
      // so it is reported rather than skipped.
      out.push({ attrs: match[1] ?? '', inner: '' });
      match = open.exec(xml);
      continue;
    }

    const closeAt = findClose(xml, tag, open.lastIndex);
    if (closeAt === -1) break;

    out.push({ attrs: match[1] ?? '', inner: xml.slice(open.lastIndex, closeAt) });
    open.lastIndex = closeAt;
    match = open.exec(xml);
  }

  return out;
}

/**
 * The index of the matching close tag, counting nested opens of the same name.
 *
 * Naively taking the first `</tag>` is wrong for anything that nests, and OOXML
 * nests constantly — a `<a:p>` inside a table cell inside a shape.
 */
function findClose(xml, tag, from) {
  const scanner = new RegExp(`<(/?)(?:\\w+:)?${tag}(\\s[^<]*?)?(/)?>`, 'g');
  scanner.lastIndex = from;

  let depth = 0;
  let match = scanner.exec(xml);

  while (match) {
    const isClose = match[1] === '/';
    const isSelfClosing = Boolean(match[3]);

    if (isClose) {
      if (depth === 0) return match.index;
      depth -= 1;
    } else if (!isSelfClosing) {
      depth += 1;
    }
    match = scanner.exec(xml);
  }

  return -1;
}

/**
 * One attribute's value, or `null`.
 *
 * A name containing a colon is matched **exactly**. That distinction is not
 * cosmetic: `<p:sldId id="256" r:id="rId1"/>` carries both, and a pattern that
 * treats the prefix as optional returns `256` for `r:id` because `id` appears
 * first. The consequence is a deck whose slides are all numbered by the order
 * they were created rather than the order they are presented in — which is
 * silently wrong, and wrong in the one field a citation depends on.
 */
export function attr(attrs, name) {
  const pattern = name.includes(':') ? name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : `(?:\\w+:)?${name}`;

  const match = new RegExp(`(?:^|\\s)${pattern}\\s*=\\s*"([^"]*)"`).exec(attrs ?? '');
  return match ? decodeEntities(match[1]) : null;
}

/**
 * The visible text inside a fragment, with tags removed.
 *
 * `<w:tab/>` and `<a:br>` become whitespace rather than nothing: without that,
 * "Name<tab>Value" collapses to "NameValue" and the row is unreadable.
 */
export function innerText(xml) {
  return decodeEntities(
    String(xml ?? '')
      .replace(/<(?:\w+:)?(?:tab|br)\s*\/?>/g, ' ')
      .replace(/<[^<>]*>/g, ''),
  );
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/**
 * `A1` → `{ column: 1, row: 1 }`; `AB12` → `{ column: 28, row: 12 }`.
 *
 * Needed because a spreadsheet row omits its empty cells entirely. Without
 * resolving the reference, a row with a gap silently shifts every value after
 * it one column to the left.
 */
export function cellReference(ref) {
  const match = /^([A-Z]+)(\d+)$/.exec(String(ref ?? '').toUpperCase());
  if (!match) return null;

  let column = 0;
  for (const char of match[1]) column = column * 26 + (char.charCodeAt(0) - 64);

  return { column, row: Number(match[2]) };
}

/**
 * Resolve a relationship id against a `_rels` part.
 *
 * @param {string} relsXml
 * @returns {Map<string, string>} rId → target path, relative to the part's folder
 */
export function relationships(relsXml) {
  const map = new Map();
  for (const { attrs } of elements(relsXml, 'Relationship')) {
    const id = attr(attrs, 'Id');
    const target = attr(attrs, 'Target');
    if (id && target) map.set(id, target.replace(/^\/+/, '').replace(/^\.\//, ''));
  }
  return map;
}
