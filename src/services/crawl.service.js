import { setTimeout as sleep } from 'node:timers/promises';

import { env } from '../config/env.js';
import { InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { decodeEntities } from '../lib/ooxml.js';
import { prisma } from '../lib/prisma.js';
import { robotsFor, USER_AGENT } from '../lib/robots.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { browserPath, looksScriptRendered, renderPage } from '../lib/page-renderer.js';
import { assertAllowedUrl, assertPublicUrl, guardedFetch, readCapped } from '../lib/url-guard.js';
import {
  extractLinks,
  htmlToBlocks,
  pageDescription,
  pageOutlineBlocks,
  pageSource,
  renderedSource,
} from '../parsers/html.parser.js';
import { DocumentBuilder } from '../parsers/parsed-document.js';
import { exposeMessage } from '../parsers/parse-error.js';
import { withLimitSlot } from './quota.service.js';

const log = createLogger('crawl');

/**
 * Fetching a customer's website (modules 16.01–16.04).
 *
 * ## One data source, many pages
 *
 * A customer adds "docs.acme.com, two levels deep" as **one** thing. They think
 * of it as one source, they re-crawl it as one source, and they delete it as
 * one source — so it is one `DataSource` whose parsed document contains every
 * page, each block carrying the URL it came from.
 *
 * The alternative — a row per page — puts forty rows in their list for
 * something they added once, and makes "re-crawl" a reconciliation problem
 * (which pages disappeared? which are new?) instead of a replacement.
 *
 * Each page becomes a level-1 heading, so the section path on every passage
 * names the page it came from and a citation can say *which* page said it.
 *
 * ## What stops it
 *
 * A crawler is a machine that makes requests to somebody else's server on our
 * IP address. Four independent limits, because any one of them alone has an
 * obvious way round:
 *
 * - **Same host by default.** A link to another domain is somebody else's site.
 * - **Depth**, so a link cycle cannot walk the whole internet.
 * - **A page cap**, so a site with a calendar widget generating infinite URLs
 *   stops rather than continuing until the disk fills.
 * - **A delay between requests**, honouring `Crawl-delay` when the site sets
 *   one.
 */

/** Bigger than any real page; a "page" larger than this is a download. */
const MAX_PAGE_BYTES = 5 * 1024 * 1024;

/** What a page must be to be read. */
const HTML_TYPES = ['text/html', 'application/xhtml+xml'];

/**
 * Start a crawl and store the result as one data source.
 *
 * @param {object} params
 * @param {string} params.agentId
 * @param {string} params.url
 * @param {number} [params.depth]        0 = just this page
 * @param {number} [params.maxPages]
 * @param {boolean} [params.sameHostOnly]
 * @param {string|null} [params.refreshInterval]  'daily' | 'weekly' | null
 * @param {(percent: number, note: string) => void} [params.onProgress]
 */
export async function crawlSite({
  url,
  depth = 1,
  maxPages = env.CRAWL_MAX_PAGES,
  sameHostOnly = true,
  useSitemap = true,
  onProgress,
}) {
  const start = await assertPublicUrl(url);
  const budget = Math.min(maxPages, env.CRAWL_MAX_PAGES);

  const builder = new DocumentBuilder('WEBPAGE');
  builder.withMeta({ startUrl: start.href, depth, sameHostOnly });

  /** @type {Array<{ url: URL, depth: number }>} */
  const queue = [{ url: start, depth: 0 }];
  const seen = new Set([normalise(start)]);

  /*
   * 2026-12-10: the site's own list of its pages. Links alone miss pages that
   * nothing links to and pages behind menus built by JavaScript; a sitemap
   * names them all. Only for a crawl that goes beyond the first page, and only
   * pages under the address the customer gave (a crawl of /docs stays in /docs).
   */
  let fromSitemap = 0;
  if (useSitemap && depth > 0) {
    onProgress?.(5, `Looking for ${start.hostname}'s sitemap`);
    for (const found of await sitemapUrls(start).catch(() => [])) {
      if (queue.length >= budget) break;
      if (!isProbablyPage(found) || !found.pathname.startsWith(sectionOf(start))) continue;
      const key = normalise(found);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ url: found, depth: 1 });
      fromSitemap += 1;
    }
  }
  const pages = [];
  const skipped = [];
  /** Pages drawn by JavaScript: read in a browser, or thin because none was available. */
  const rendering = { rendered: 0, unavailable: 0, failed: 0 };

  let lastRequestAt = 0;
  /** Links the page budget stopped us queueing. */
  let withheld = 0;

  while (queue.length > 0 && pages.length < budget) {
    const { url: current, depth: currentDepth } = queue.shift();

    const robots = await robotsFor(current).catch(() => null);

    if (robots && !robots.allows(current.pathname + current.search)) {
      // Recorded rather than silently dropped: a customer whose own site
      // disallows the path they typed needs to know that is why.
      skipped.push({ url: current.href, reason: 'robots.txt disallows it' });
      continue;
    }

    /*
     * The delay is between *requests*, not per page, and it is measured from
     * the last one — so time already spent parsing counts towards it rather
     * than being added to it.
     */
    const delay = Math.max(robots?.crawlDelayMs ?? 0, env.CRAWL_DELAY_MS);
    const waited = Date.now() - lastRequestAt;
    if (lastRequestAt && waited < delay) await sleep(delay - waited);

    lastRequestAt = Date.now();
    onProgress?.(
      Math.min(90, 10 + Math.round((80 * pages.length) / budget)),
      `Reading ${current.hostname}${current.pathname} (${pages.length + 1} of up to ${budget})`,
    );

    let page;
    try {
      page = await fetchPage(current);
    } catch (error) {
      skipped.push({ url: current.href, reason: error.message });
      log.debug({ url: current.href, err: error }, 'Skipped a page');
      continue;
    }

    if (!page) continue;
    if (page.rendering) rendering[page.rendering] += 1;

    pages.push({
      url: page.url.href,
      path: page.url.pathname + page.url.search,
      title: page.title,
      description: page.description,
      blocks: page.blocks.length,
    });

    // The page's own URL heads its section, so every passage beneath it can be
    // traced to the page that said it.
    const href = page.url.href;
    builder.add({ kind: 'heading', level: 1, text: page.title || href, url: href });
    /*
     * 2026-12-10: every page says what it is — its address and route, that it
     * is the home/landing page when it is, and its description — then its text,
     * its structure (links, buttons, forms) and its markup. "Give me the
     * landing page code" then has a passage that says "landing page" and one
     * that holds the code.
     */
    const isHome = page.url.pathname === '/' || page.url.pathname === '';
    builder.add({
      kind: 'paragraph',
      text: `Page address: ${href} (route ${page.url.pathname || '/'})${isHome ? `. This is the home page — the landing page — of ${page.url.hostname}.` : '.'}`,
      url: href,
    });
    if (page.description)
      {builder.add({ kind: 'paragraph', text: `Page description: ${page.description}`, url: href });}
    for (const block of page.blocks) builder.add({ ...block, url: href });
    for (const block of page.outline) builder.add({ ...block, url: href });
    if (page.source) {
      builder.add({
        kind: 'heading',
        level: 2,
        text: `Source code of ${isHome ? 'the landing page' : page.title || href}`,
        url: href,
      });
      builder.add({ kind: 'code', language: 'html', text: page.source, url: href });
    }

    if (currentDepth >= depth) continue;

    for (const link of page.links) {
      if (pages.length + queue.length >= budget) {
        /*
         * Counted, not just broken out of.
         *
         * The queue stops growing at the budget, so by the time the loop ends
         * it is empty — and a warning that checked `queue.length` would never
         * fire, however much of the site was left unread. The customer would
         * be told nothing about why their 200-page site produced 50 pages.
         */
        withheld += 1;
        continue;
      }

      let next;
      try {
        next = assertAllowedUrl(link);
      } catch {
        continue; // A blocked or malformed link is simply not followed.
      }

      if (sameHostOnly && next.hostname !== start.hostname) continue;
      if (!isProbablyPage(next)) continue;

      const key = normalise(next);
      if (seen.has(key)) continue;

      seen.add(key);
      queue.push({ url: next, depth: currentDepth + 1 });
    }
  }

  if (pages.length === 0) {
    const reason = skipped[0]?.reason ?? 'nothing could be read';
    throw exposeMessage(new Error(`No pages could be read from ${start.href} — ${reason}.`));
  }

  if (withheld > 0 || queue.length > 0) {
    builder.warn(
      `Stopped at ${budget} pages — ${withheld + queue.length} more were found and not read. ` +
        'Raise the page limit, or crawl a more specific address, to take in more of the site.',
    );
  }

  if (rendering.unavailable > 0 || rendering.failed > 0) {
    builder.warn(
      `${rendering.unavailable + rendering.failed} page(s) are built by JavaScript and could not be opened in a browser, ${
        browserPath()
          ? 'so only their plain download was read. Try the crawl again; if it repeats, paste the page HTML instead.'
          : 'because this server has no Chrome or Chromium. Install one (or set BROWSER_PATH) and crawl again to read them fully.'
      }`,
    );
  }

  for (const { url: skippedUrl, reason } of skipped.slice(0, 5)) {
    builder.warn(`Skipped ${skippedUrl}: ${reason}`);
  }

  onProgress?.(95, 'Writing up the pages');

  /*
   * A site map of everything read, as one section: "which pages does the site
   * have?", "what is the pricing page's address?" and "list the routes" are
   * answered from here.
   */
  builder.add({ kind: 'heading', level: 1, text: `Site map of ${start.hostname}` });
  builder.add({
    kind: 'paragraph',
    text: `${start.hostname} has these ${pages.length} pages (routes), read on ${new Date().toISOString().slice(0, 10)}:`,
  });
  for (const entry of pages) {
    builder.add({
      kind: 'list_item',
      text: `${entry.path || '/'} — ${entry.title || 'untitled'}${entry.description ? ` — ${entry.description}` : ''} (${entry.url})`,
    });
  }

  return builder
    .withTitle(pages[0].title || start.hostname)
    .withMeta({ pageCount: pages.length, pages, skippedCount: skipped.length, fromSitemap, rendering })
    .build();
}

/** The path a crawl stays within: the start page's directory. */
function sectionOf(start) {
  return start.pathname.endsWith('/') ? start.pathname : start.pathname.replace(/[^/]*$/, '');
}

const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;

/**
 * Page addresses from the site's sitemap(s): those robots.txt names, else
 * `/sitemap.xml`. A sitemap index is followed one level (up to five sitemaps).
 * Every address goes through the same SSRF gate as a link.
 *
 * @param {URL} start
 * @returns {Promise<URL[]>}
 */
async function sitemapUrls(start) {
  const robots = await robotsFor(start).catch(() => null);
  const candidates = robots?.sitemaps?.length
    ? robots.sitemaps.slice(0, 3)
    : [`${start.origin}/sitemap.xml`, `${start.origin}/sitemap_index.xml`];

  const pages = [];
  const visited = new Set();
  const read = async (address, nested) => {
    if (visited.has(address) || visited.size >= 6) return;
    visited.add(address);
    let target;
    try {
      target = assertAllowedUrl(address);
    } catch {
      return;
    }
    if (target.hostname !== start.hostname) return;
    const { response } = await guardedFetch(target, {
      timeoutMs: env.CRAWL_TIMEOUT_MS,
      headers: { 'user-agent': USER_AGENT, accept: 'application/xml,text/xml' },
      maxBytes: MAX_SITEMAP_BYTES,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const xml = (await readCapped(response, MAX_SITEMAP_BYTES)).toString('utf8');
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));
    if (/<sitemapindex\b/i.test(xml)) {
      if (!nested) for (const child of locs.slice(0, 5)) await read(child, true).catch(() => {});
      return;
    }
    for (const loc of locs) {
      try {
        const url = assertAllowedUrl(loc);
        if (url.hostname === start.hostname) pages.push(url);
      } catch {
        /* not a page we may fetch */
      }
    }
  };
  for (const candidate of candidates) {
    await read(candidate, false).catch(() => {});
    if (pages.length > 0) break;
  }
  return pages;
}

/**
 * Fetch one page and read it, or return null if it is not a page.
 *
 * @param {URL} url
 */
async function fetchPage(url) {
  const { response, url: finalUrl } = await guardedFetch(url, {
    timeoutMs: env.CRAWL_TIMEOUT_MS,
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
    maxBytes: MAX_PAGE_BYTES,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`the server answered ${response.status}`);
  }

  /*
   * A link to a PDF or a zip is common on a documentation site. It is not an
   * error and it is not a page — the customer can upload the file itself if
   * they want it, and guessing would put a binary through an HTML parser.
   */
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (contentType && !HTML_TYPES.includes(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`it is ${contentType}, not a web page`);
  }

  let html = (await readCapped(response, MAX_PAGE_BYTES)).toString('utf8');
  let blocks = htmlToBlocks(html);
  let pageUrl = finalUrl;
  let rendering = null;

  /*
   * 2026-12-22: an app shell — scripts and an empty root — is opened in a
   * browser and read as people see it. Without a browser the download is used,
   * and the crawl says why the page is thin.
   */
  if (looksScriptRendered(html, textOf(blocks))) {
    rendering = 'unavailable';
    try {
      const rendered = await renderPage(finalUrl);
      if (rendered) {
        // The browser may have been sent somewhere else; it is checked like any link.
        pageUrl = await assertPublicUrl(rendered.url);
        html = rendered.html;
        blocks = htmlToBlocks(html);
        rendering = 'rendered';
      }
    } catch (error) {
      rendering = 'failed';
      log.warn(
        { url: finalUrl.href, err: error },
        'Could not open a page in the browser; using the download',
      );
    }
  }

  return {
    url: pageUrl,
    rendering,
    title: titleOf(html),
    description: pageDescription(html),
    blocks,
    outline: pageOutlineBlocks(html, pageUrl),
    source: rendering === 'rendered' ? renderedSource(html) : pageSource(html),
    links: extractLinks(html, pageUrl),
  };
}

/** Characters of readable text in a page's blocks. */
const textOf = (blocks) => blocks.reduce((sum, block) => sum + String(block.text ?? '').length, 0);

function titleOf(html) {
  const match = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title\s*>/i.exec(html);
  // `&amp;` in a title is a `&` to a reader.
  return match
    ? decodeEntities(match[1])
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : null;
}

/**
 * A URL worth queueing.
 *
 * Extensions that are plainly not pages are skipped before they cost a request.
 * The check is on the path only, because a query string frequently carries a
 * filename that is not what will be served.
 */
function isProbablyPage(url) {
  return !/\.(?:pdf|zip|gz|tar|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|ico|mp[34]|mov|avi|css|js|json|xml|rss)$/i.test(
    url.pathname,
  );
}

/** Two URLs that differ only by trailing slash or fragment are one page. */
function normalise(url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.origin}${path}${url.search}`;
}

// =============================================================================
//  Creating and refreshing a crawled source
// =============================================================================

/**
 * Add a website as a data source (module 16.01).
 *
 * The row is created immediately and the crawl runs in the pipeline, exactly
 * like an upload — a crawl of forty pages takes minutes, and a request that
 * waits for it is a request that times out.
 *
 * @param {object} params
 */
export async function addWebsite(
  tenantId,
  { agentId, url, depth = 1, maxPages, sameHostOnly = true, refreshInterval = null, uploadedById },
) {
  const target = await assertPublicUrl(url);

  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null } });
  if (!agent) throw new NotFoundError('Agent');

  const robots = await robotsFor(target).catch(() => null);
  if (robots && !robots.available) {
    throw new InvalidStateError(
      `${target.hostname} is not accepting crawlers at the moment. Its robots.txt could not be read, ` +
        'which the standard says means the whole site is off-limits.',
    );
  }
  if (robots && !robots.allows(target.pathname + target.search)) {
    throw new InvalidStateError(
      `${target.hostname}/robots.txt asks crawlers not to read that address. Nothing was fetched.`,
    );
  }

  const existing = await prisma.dataSource.findFirst({
    where: { tenantId, agentId, sourceUrl: target.href, deletedAt: null },
  });
  if (existing) {
    throw new InvalidStateError(
      'That address is already a source for this agent. Re-crawl it instead of adding it twice.',
    );
  }

  const dataSource = await withLimitSlot(tenantId, 'data_sources', () => runAsSystem('create a crawl source', () =>
    prisma.dataSource.create({
      data: {
        tenantId,
        agentId,
        type: 'WEBPAGE',
        name: target.hostname + (target.pathname === '/' ? '' : target.pathname),
        sourceUrl: target.href,
        crawlDepth: depth,
        refreshInterval,
        nextRefreshAt: nextRefreshFrom(refreshInterval),
        status: 'UPLOADED',
        statusMessage: 'Queued for crawling.',
        // A crawl has no stored file; the parsed document is written by the
        // pipeline exactly as it is for an upload.
        storageProvider: null,
        uploadedById: uploadedById ?? null,
        metadata: { crawl: { maxPages: maxPages ?? env.CRAWL_MAX_PAGES, sameHostOnly } },
      },
    }),
  ));

  return dataSource;
}

/**
 * Store pasted HTML as a source (module 16.05).
 *
 * Separate from a crawl because there is nothing to fetch: somebody has pasted
 * the markup of a page that is behind a login, or that renders with JavaScript
 * this crawler does not run. It is the escape hatch for both.
 */
export async function addHtmlSnippet(tenantId, { agentId, title, html, uploadedById }) {
  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null } });
  if (!agent) throw new NotFoundError('Agent');

  if (!String(html ?? '').trim()) throw new ValidationError({ html: '' }, 'There is no HTML here to read.');

  return withLimitSlot(tenantId, 'data_sources', () => runAsSystem('create an html source', () =>
    prisma.dataSource.create({
      data: {
        tenantId,
        agentId,
        type: 'HTML_SNIPPET',
        name: title,
        status: 'UPLOADED',
        statusMessage: 'Queued for processing.',
        storageProvider: null,
        uploadedById: uploadedById ?? null,
        // Small enough to sit on the row: this is text somebody pasted into a
        // form, not a file, and it has no other home.
        metadata: { html: String(html) },
      },
    }),
  ));
}

/**
 * Re-crawl a website now.
 *
 * The same job that ran the first time — a crawl is a full replacement, so
 * there is nothing to reconcile. Pages that no longer exist simply stop being
 * in the result, and their passages go with the rest when chunking replaces
 * the set.
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 */
export async function recrawlNow(tenantId, dataSourceId) {
  const { queueIngestion } = await import('./ingestion.service.js');

  const source = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null },
  });
  if (!source) throw new NotFoundError('Data source');

  if (source.type !== 'WEBPAGE') {
    throw new InvalidStateError('Only a website can be crawled again. Upload the file again instead.');
  }

  await runAsSystem('reset a source for re-crawling', () =>
    prisma.dataSource.update({
      where: { id: dataSourceId },
      data: {
        status: 'UPLOADED',
        statusMessage: 'Queued for crawling again.',
        nextRefreshAt: nextRefreshFrom(source.refreshInterval),
      },
    }),
  );

  const job = await queueIngestion({
    tenantId,
    agentId: source.agentId,
    dataSourceId,
    metadata: { reason: 'manual-recrawl' },
  });

  return { jobId: job.id };
}

/**
 * Turn automatic re-crawling on or off for one source.
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 * @param {'daily'|'weekly'|null} interval
 */
export async function setRefreshInterval(tenantId, dataSourceId, interval) {
  const source = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null },
  });
  if (!source) throw new NotFoundError('Data source');

  if (source.type !== 'WEBPAGE') {
    throw new InvalidStateError('Only a website changes on its own, so only a website can be refreshed.');
  }

  const updated = await runAsSystem('set a refresh interval', () =>
    prisma.dataSource.update({
      where: { id: dataSourceId },
      data: { refreshInterval: interval, nextRefreshAt: nextRefreshFrom(interval) },
    }),
  );

  return { refreshInterval: updated.refreshInterval, nextRefreshAt: updated.nextRefreshAt };
}

/** When a source with this cadence should next be crawled. */
export function nextRefreshFrom(interval, from = new Date()) {
  if (interval === 'daily') return new Date(from.getTime() + 24 * 60 * 60_000);
  if (interval === 'weekly') return new Date(from.getTime() + 7 * 24 * 60 * 60_000);
  return null;
}

/**
 * Re-crawl the sources that are due (module 16.04).
 *
 * A website changes; an uploaded PDF does not. This is the only ingestion path
 * that runs again on its own, which is also why it is the only one that needs a
 * cap on how much work one sweep can start.
 *
 * @param {{ limit?: number }} [options]
 */
export async function runCrawlRefresh({ limit = 20 } = {}) {
  const { queueIngestion } = await import('./ingestion.service.js');

  const due = await runAsSystem('find crawls due for refresh', () =>
    prisma.dataSource.findMany({
      where: {
        type: 'WEBPAGE',
        deletedAt: null,
        refreshInterval: { not: null },
        nextRefreshAt: { lte: new Date() },
        /*
         * Not one that is already being worked on — a site slower than its own
         * refresh interval would otherwise queue itself repeatedly.
         *
         * The test is a live *job*, not the source's status. Status is where
         * the pipeline currently stops, which moves every time a phase lands:
         * checking it excluded every completed crawl the moment `EMBEDDING`
         * became the resting state.
         */
        jobs: { none: { status: { in: ['QUEUED', 'RUNNING'] } } },
      },
      orderBy: { nextRefreshAt: 'asc' },
      take: limit,
      select: { id: true, tenantId: true, agentId: true, refreshInterval: true, sourceUrl: true },
    }),
  );

  let queued = 0;

  for (const source of due) {
    try {
      await runAsSystem('schedule the next refresh', () =>
        prisma.dataSource.update({
          where: { id: source.id },
          data: { nextRefreshAt: nextRefreshFrom(source.refreshInterval) },
        }),
      );

      await queueIngestion({
        tenantId: source.tenantId,
        agentId: source.agentId,
        dataSourceId: source.id,
        metadata: { reason: 'scheduled-refresh' },
      });
      queued += 1;
    } catch (error) {
      // One site being unreachable must not stop the rest of the sweep.
      log.error({ err: error, dataSourceId: source.id }, 'Could not queue a refresh');
    }
  }

  return { examined: due.length, queued };
}
