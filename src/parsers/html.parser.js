import { decodeEntities } from '../lib/ooxml.js';
import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * HTML into blocks (modules 16.01, 16.05).
 *
 * ## Finding the article inside the page
 *
 * A documentation page is perhaps 15% article and 85% navigation, sidebar,
 * cookie banner, footer and script. Ingesting all of it is worse than useless:
 * the same navigation appears on every one of forty crawled pages, so the index
 * fills with forty near-identical passages that compete with real content for
 * every retrieval, and a question about "pricing" returns the header menu.
 *
 * Two passes, cheapest first:
 *
 * 1. **Strip what is never content** — `script`, `style`, `nav`, `header`,
 *    `footer`, `aside`, `form`, `noscript`, and anything HTML5 already labels
 *    as navigation (`role="navigation"`, `aria-hidden`).
 * 2. **Prefer a container the page itself nominates** — `<main>`, `<article>`,
 *    or `role="main"`. A page that says where its content is should be
 *    believed; falling back to `<body>` is for pages that do not.
 *
 * This is deliberately not a readability-score implementation. Scoring every
 * node by text-to-link ratio is what a general-purpose article extractor needs
 * for arbitrary news sites; the pages a customer crawls are their own product
 * documentation, and those overwhelmingly use the semantic elements.
 *
 * ## No DOM parser
 *
 * Same reasoning as `ooxml.js`: a DOM implementation is a large dependency and
 * an entity-expansion surface, for the job of pulling text out of tags. The
 * scanner here is tolerant of the malformed markup real pages contain, where a
 * strict parser would refuse the page outright.
 */

/** Removed with their contents — none of it is ever the article. */
const DROPPED_ELEMENTS = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'form',
  'nav',
  'header',
  'footer',
  'aside',
  'dialog',
];

/** Block-level elements whose text becomes its own block. */
const TEXT_BLOCKS = 'h1|h2|h3|h4|h5|h6|p|li|dt|dd|blockquote|pre|figcaption|td|th';

/**
 * @param {Buffer|string} input
 * @param {{ filename?: string, url?: string, type?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parseHtml(input, { filename, url, type = 'HTML_SNIPPET' } = {}) {
  const html = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  if (!html.trim()) throw new ParseError('There is no HTML here to read.');

  const builder = new DocumentBuilder(type);
  const blocks = htmlToBlocks(html);

  if (blocks.length === 0) {
    throw new ParseError(
      'No readable text was found on this page. It may render its content with JavaScript, which ' +
        'this crawler does not run.',
    );
  }

  builder.withTitle(pageTitle(html) ?? stripExtension(filename) ?? url ?? null);
  const description = metaContent(html, 'description');
  if (description) builder.add({ kind: 'paragraph', text: `Page description: ${description}`, ...(url ? { url } : {}) });
  for (const block of blocks) builder.add({ ...block, ...(url ? { url } : {}) });

  /*
   * 2026-12-10: the page's structure and its markup are kept too, not only its
   * prose — so the agent can say what is on the page (links, buttons, forms)
   * and give the HTML itself when somebody asks for it.
   */
  for (const block of pageOutlineBlocks(html, url ?? 'about:blank')) builder.add({ ...block, ...(url ? { url } : {}) });
  const source = pageSource(html);
  if (source) builder.add({ kind: 'code', language: 'html', text: source, ...(url ? { url } : {}) });

  return builder
    .withMeta({
      url: url ?? null,
      description: metaContent(html, 'description'),
      language: attributeOf(html, 'html', 'lang'),
    })
    .build();
}

/**
 * Turn a page into blocks.
 *
 * Exported because the crawler renders many pages into one document and needs
 * the blocks rather than a finished `ParsedDocument`.
 */
export function htmlToBlocks(html) {
  const content = mainContent(stripNoise(html));
  const blocks = [];

  /*
   * `<tr>` is a token in its own right, not an element to descend into.
   * Matching it with content would swallow its own cells, and omitting it
   * entirely runs every row of a table into the next one — a pricing table
   * then becomes a single passage reading "Plan | Price | Starter | 999".
   */
  const scanner = new RegExp(`<tr(?:\\s[^>]*)?>|<(${TEXT_BLOCKS})(\\s[^>]*)?>([\\s\\S]*?)</\\1\\s*>`, 'gi');
  let match = scanner.exec(content);
  let pendingRow = [];

  const flushRow = () => {
    if (pendingRow.length === 0) return;
    blocks.push({ kind: 'table_row', cells: pendingRow, text: pendingRow.join(' | ') });
    pendingRow = [];
  };

  while (match) {
    // A row boundary closes whatever cells were collecting.
    if (!match[1]) {
      flushRow();
      match = scanner.exec(content);
      continue;
    }

    const tag = match[1].toLowerCase();
    const text = textOf(match[3], { preserveLines: tag === 'pre' });

    if (tag === 'td' || tag === 'th') {
      if (text) pendingRow.push(text);
      match = scanner.exec(content);
      continue;
    }

    flushRow();

    if (text) {
      if (tag[0] === 'h' && tag.length === 2) {
        blocks.push({ kind: 'heading', level: Number(tag[1]), text });
      } else if (tag === 'li' || tag === 'dt' || tag === 'dd') {
        blocks.push({ kind: 'list_item', text });
      } else {
        blocks.push({ kind: 'paragraph', text });
      }
    }

    match = scanner.exec(content);
  }

  flushRow();

  /*
   * A page with no block elements at all — a single `<div>` of text, which
   * some site builders produce — would otherwise yield nothing. Falling back
   * to the whole stripped body is worse than proper extraction and much better
   * than an empty document.
   */
  if (blocks.length === 0) {
    const fallback = textOf(content);
    if (fallback) {
      for (const paragraph of fallback.split(/\n{2,}/)) {
        const trimmed = paragraph.trim();
        if (trimmed) blocks.push({ kind: 'paragraph', text: trimmed });
      }
    }
  }

  return blocks;
}

/** Remove elements that are never article text, with everything inside them. */
function stripNoise(html) {
  let out = html.replace(/<!--[\s\S]*?-->/g, '');

  for (const tag of DROPPED_ELEMENTS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}\\s*>`, 'gi'), ' ');
    // Unclosed `<script>` at the end of a truncated page.
    out = out.replace(new RegExp(`<${tag}\\b[^>]*/?>`, 'gi'), ' ');
  }

  // Elements the page itself marks as chrome, whatever they are called.
  out = out.replace(
    /<(\w+)[^>]*\b(?:role="(?:navigation|banner|contentinfo|search|complementary)"|aria-hidden="true"|hidden)[^>]*>[\s\S]*?<\/\1\s*>/gi,
    ' ',
  );

  return out;
}

/**
 * The container the page nominates as its content, or the body.
 *
 * `<main>` first, then `role="main"`, then `<article>` — in that order because
 * a page can contain several articles (a blog index) but only one main.
 */
function mainContent(html) {
  const main = firstElement(html, 'main') ?? firstRoleMain(html) ?? firstElement(html, 'article');
  if (main) return main;

  return firstElement(html, 'body') ?? html;
}

function firstElement(html, tag) {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*)</${tag}\\s*>`, 'i').exec(html);
  return match ? match[1] : null;
}

function firstRoleMain(html) {
  const match = /<(\w+)[^>]*\brole="main"[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(html);
  return match ? match[2] : null;
}

/**
 * Visible text from a fragment.
 *
 * `<br>` becomes a space rather than nothing, or "line one<br>line two" reads
 * as "line oneline two". Inside `<pre>` the line structure is kept, because a
 * code sample collapsed onto one line is a code sample nobody can use.
 */
function textOf(fragment, { preserveLines = false } = {}) {
  const withBreaks = String(fragment ?? '').replace(/<br\s*\/?>/gi, preserveLines ? '\n' : ' ');
  const stripped = withBreaks.replace(/<[^>]*>/g, ' ');
  const decoded = decodeEntities(stripped).replace(/&nbsp;/gi, ' ');

  return preserveLines
    ? decoded
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : decoded.replace(/\s+/g, ' ').trim();
}

function pageTitle(html) {
  const og = metaContent(html, 'og:title');
  if (og) return og;

  const match = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title\s*>/i.exec(html);
  return match ? textOf(match[1]) || null : null;
}

function metaContent(html, name) {
  const pattern = new RegExp(
    `<meta[^>]*\\b(?:name|property)="${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}"[^>]*>`,
    'i',
  );
  const tag = pattern.exec(html)?.[0];
  if (!tag) return null;

  const content = /\bcontent="([^"]*)"/i.exec(tag)?.[1];
  return content ? decodeEntities(content).trim() || null : null;
}

function attributeOf(html, tag, attribute) {
  const element = new RegExp(`<${tag}\\b[^>]*>`, 'i').exec(html)?.[0];
  if (!element) return null;

  const value = new RegExp(`\\b${attribute}="([^"]*)"`, 'i').exec(element)?.[1];
  return value ? value.trim() || null : null;
}

/**
 * Every link on the page, resolved against its own URL.
 *
 * Used by the crawler to decide where to go next. Fragments are dropped —
 * `/docs#pricing` and `/docs` are the same page, and crawling both fetches it
 * twice and indexes it twice.
 *
 * @param {string} html
 * @param {string|URL} base
 * @returns {string[]} absolute URLs, deduplicated, in document order
 */
export function extractLinks(html, base) {
  const found = new Set();
  // Double, single or no quotes: real pages use all three.
  const anchors = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>/gi;

  let match = anchors.exec(html);
  while (match) {
    const href = decodeEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
    match = anchors.exec(html);

    if (!href || href.startsWith('#')) continue;
    // `javascript:`, `mailto:` and `tel:` are not pages.
    if (/^(?:javascript|mailto|tel|data|blob):/i.test(href)) continue;

    try {
      const url = new URL(href, base);
      url.hash = '';
      found.add(url.href);
    } catch {
      // A malformed href on somebody's page is not our problem to report.
    }
  }

  return [...found];
}

// =============================================================================
//  Structure and source (2026-12-10)
// =============================================================================

/** The most markup kept per page: enough for any real page's body. */
export const MAX_SOURCE_CHARS = 60_000;

/**
 * The page's own markup, readable and safe to quote: `<body>` (or the whole
 * fragment), without scripts, styles, comments, inline SVG drawings, tracking
 * pixels or base64 blobs — the parts nobody means by "the code of this page"
 * and that would drown the markup that is.
 *
 * @param {string} html
 * @returns {string|null}
 */
export function pageSource(html) {
  let out = firstElement(String(html ?? ''), 'body') ?? String(html ?? '');
  out = out
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, '<svg><!-- icon --></svg>')
    .replace(/\s(?:src|href|srcset)="data:[^"]{200,}"/gi, ' src="data:…"')
    .replace(/\son[a-z]+="[^"]*"/gi, '')
    // Indentation is kept; runs of blank lines are not.
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!out) return null;
  return out.length > MAX_SOURCE_CHARS ? `${out.slice(0, MAX_SOURCE_CHARS)}\n<!-- … truncated -->` : out;
}

/**
 * The markup of a page drawn by JavaScript (2026-12-22): what the browser
 * built, without the styling attributes that make up most of it, and shorter.
 * It is not the site's source file — there is none to quote — but it shows
 * the page's structure, and a third of it is worth embedding, not all.
 *
 * @param {string} html
 */
export function renderedSource(html) {
  const out = pageSource(html);
  if (!out) return null;
  const lean = out
    .replace(/\s(?:class|style|data-[\w-]+|aria-hidden|tabindex|role)="[^"]*"/gi, '')
    .replace(/<(div|span)>\s*<\/\1>/gi, '')
    .replace(/\n{3,}/g, '\n\n');
  return lean.length > RENDERED_SOURCE_CHARS ? `${lean.slice(0, RENDERED_SOURCE_CHARS)}\n<!-- … truncated -->` : lean;
}

const RENDERED_SOURCE_CHARS = 15_000;

const attrIn = (tag, name) =>
  decodeEntities(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i')
      .exec(tag)
      ?.slice(1)
      .find((value) => value !== undefined) ?? '',
  ).trim();

/**
 * What is on a page beyond its prose, as plain sentences: where its links go
 * (the routes of the site), its buttons, its forms and their fields, its
 * images. Navigation and footers are dropped from the article text on purpose,
 * so this is where a site's menus survive.
 *
 * @param {string} html
 * @param {string|URL} base
 * @returns {Array<{kind: string, text: string, level?: number}>}
 */
export function pageOutlineBlocks(html, base) {
  const source = String(html ?? '').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  const blocks = [];
  const line = (text) => blocks.push({ kind: 'list_item', text });

  const links = new Map();
  for (const match of source.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const href = attrIn(match[1], 'href');
    const label = textOf(match[2]) || attrIn(match[1], 'aria-label') || attrIn(match[1], 'title');
    if (!href || href.startsWith('#') || /^(?:javascript|data|blob):/i.test(href)) continue;
    let target = href;
    try {
      const url = new URL(href, base);
      target = /^https?:$/.test(url.protocol) ? url.href : href;
    } catch {
      /* keep as written */
    }
    if (!links.has(target)) links.set(target, label);
    if (links.size >= 80) break;
  }

  const buttons = [
    ...new Set(
      [...source.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button\s*>/gi)]
        .map((m) => textOf(m[1]))
        .filter(Boolean),
    ),
  ].slice(0, 30);

  const forms = [...source.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)].slice(0, 10).map((form) => {
    const fields = [...form[2].matchAll(/<(input|select|textarea)\b([^>]*)>/gi)]
      .map((field) => {
        const type = field[1].toLowerCase() === 'input' ? attrIn(field[2], 'type') || 'text' : field[1].toLowerCase();
        const name = attrIn(field[2], 'name') || attrIn(field[2], 'id') || attrIn(field[2], 'placeholder');
        return type === 'hidden' || !name ? null : `${name} (${type}${/\brequired\b/i.test(field[2]) ? ', required' : ''})`;
      })
      .filter(Boolean);
    const action = attrIn(form[1], 'action');
    return `Form${action ? ` posting to ${action}` : ''}${attrIn(form[1], 'method') ? ` (${attrIn(form[1], 'method').toUpperCase()})` : ''}: ${fields.join(', ') || 'no named fields'}`;
  });

  const images = [...source.matchAll(/<img\b([^>]*)>/gi)]
    .map((m) => attrIn(m[1], 'alt'))
    .filter(Boolean)
    .slice(0, 30);

  if (links.size + buttons.length + forms.length + images.length === 0) return blocks;

  blocks.push({ kind: 'heading', level: 2, text: 'Page structure' });
  for (const [target, label] of links) line(`Link: ${label || '(no text)'} → ${target}`);
  if (buttons.length) line(`Buttons: ${buttons.join(', ')}`);
  for (const form of forms) line(form);
  if (images.length) line(`Images: ${images.join('; ')}`);
  return blocks;
}

/** A page's meta description, for the crawler. */
export function pageDescription(html) {
  return metaContent(String(html ?? ''), 'description') ?? metaContent(String(html ?? ''), 'og:description');
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
