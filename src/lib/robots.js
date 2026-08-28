import { createLogger } from './logger.js';
import { guardedFetch, readCapped } from './url-guard.js';

const log = createLogger('robots');

/**
 * `robots.txt`, respected (module 16.03).
 *
 * ## Why a crawler that ignores it is a liability
 *
 * This crawler runs from our servers, with our IP addresses, on behalf of a
 * customer who typed a URL. If it hammers a site or walks into an area the
 * owner marked off, the complaint arrives at us — and one customer pointing it
 * at a competitor's site can get *our* address blocked for everybody.
 *
 * Respecting `robots.txt` is also the thing that makes "same domain by default"
 * meaningful: a customer crawling their own documentation is doing something
 * ordinary, and the site's own rules are the clearest signal of what ordinary
 * means there.
 *
 * ## What is implemented
 *
 * The parts of the original standard that sites actually use:
 *
 * - `User-agent` groups, with the most specific matching group winning and `*`
 *   as the fallback.
 * - `Allow` and `Disallow`, longest-match-wins, as every major crawler does —
 *   the original 1994 draft says first-match, but nobody has behaved that way
 *   for twenty years and sites are written expecting the modern rule.
 * - `Crawl-delay`, honoured up to a ceiling.
 * - `Sitemap`, collected but not yet used.
 *
 * Wildcards (`*`) and end-anchors (`$`) in paths are supported, because
 * `Disallow: /*.pdf$` is common enough that ignoring it means fetching things
 * the owner asked us not to.
 */

/** Sent as the User-agent, and matched against groups in robots.txt. */
export const CRAWLER_TOKEN = 'AgentPlatformBot';
export const USER_AGENT = `${CRAWLER_TOKEN}/1.0 (+https://example.com/bot)`;

/** A robots.txt bigger than this is not a robots.txt. */
const MAX_ROBOTS_BYTES = 512 * 1024;

/** Politeness has an upper bound: a site asking for 5 minutes gets 10 seconds. */
const MAX_CRAWL_DELAY_MS = 10_000;

/**
 * Cached per origin for the life of a crawl run.
 *
 * Re-fetching `robots.txt` for every one of forty pages is forty requests to
 * say the same thing, which is itself the rudeness the file exists to prevent.
 *
 * @type {Map<string, { rules: object, fetchedAt: number }>}
 */
const cache = new Map();
const CACHE_TTL_MS = 60 * 60_000;

/** @param {string} origin */
export function forgetRobots(origin) {
  if (origin) cache.delete(origin);
  else cache.clear();
}

/**
 * Fetch and parse the rules for an origin.
 *
 * @param {URL} url  any URL on the origin
 * @returns {Promise<{ allows: (path: string) => boolean, crawlDelayMs: number, sitemaps: string[], available: boolean }>}
 */
export async function robotsFor(url) {
  const origin = url.origin;
  const cached = cache.get(origin);

  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.rules;

  const rules = await load(origin);
  cache.set(origin, { rules, fetchedAt: Date.now() });
  return rules;
}

async function load(origin) {
  try {
    const { response } = await guardedFetch(`${origin}/robots.txt`, {
      timeoutMs: 10_000,
      headers: { 'user-agent': USER_AGENT, accept: 'text/plain' },
    });

    /*
     * A 404 means no rules, which means everything is allowed. A 5xx does
     * **not** — the standard says a server error means the whole site is
     * off-limits, and that is the right reading: a site that is struggling is
     * the last one to start crawling.
     */
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => {});
      return parseRobots('');
    }

    if (response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      log.warn({ origin, status: response.status }, 'robots.txt errored; treating the site as off-limits');
      return { allows: () => false, crawlDelayMs: 0, sitemaps: [], available: false };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return parseRobots('');
    }

    const body = await readCapped(response, MAX_ROBOTS_BYTES);
    return parseRobots(body.toString('utf8'));
  } catch (error) {
    // Unreachable is not the same as forbidding. A site with no robots.txt and
    // a flaky DNS answer should not become permanently uncrawlable.
    log.debug({ origin, err: error }, 'Could not read robots.txt; assuming no rules');
    return parseRobots('');
  }
}

/**
 * @param {string} text
 * @returns {{ allows: (path: string) => boolean, crawlDelayMs: number, sitemaps: string[], available: boolean }}
 */
export function parseRobots(text) {
  /** @type {Map<string, { allow: string[], disallow: string[], delay: number|null }>} */
  const groups = new Map();
  const sitemaps = [];

  let currentAgents = [];
  // A blank line ends a group, so consecutive `User-agent` lines share rules
  // but a `User-agent` after a rule starts a new group.
  let sawRuleInGroup = false;

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) {
      currentAgents = [];
      sawRuleInGroup = false;
      continue;
    }

    const separator = line.indexOf(':');
    if (separator === -1) continue;

    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }

    if (field === 'user-agent') {
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      const agent = value.toLowerCase();
      currentAgents.push(agent);
      if (!groups.has(agent)) groups.set(agent, { allow: [], disallow: [], delay: null });
      continue;
    }

    if (currentAgents.length === 0) continue;
    sawRuleInGroup = true;

    for (const agent of currentAgents) {
      const group = groups.get(agent);
      if (field === 'allow' && value) group.allow.push(value);
      else if (field === 'disallow') group.disallow.push(value);
      else if (field === 'crawl-delay') {
        const seconds = Number(value);
        if (Number.isFinite(seconds) && seconds > 0) group.delay = seconds;
      }
    }
  }

  // Our own name wins over the wildcard, which is the whole point of naming a
  // crawler: a site that wants to allow us specifically can.
  const group = groups.get(CRAWLER_TOKEN.toLowerCase()) ?? groups.get('*') ?? null;

  if (!group) {
    return { allows: () => true, crawlDelayMs: 0, sitemaps, available: true };
  }

  return {
    allows: (path) => isAllowed(path, group),
    crawlDelayMs: group.delay ? Math.min(group.delay * 1000, MAX_CRAWL_DELAY_MS) : 0,
    sitemaps,
    available: true,
  };
}

/**
 * Longest match wins, and `Allow` wins a tie.
 *
 * `Disallow: /docs` with `Allow: /docs/public` has to permit the public
 * subtree, which first-match ordering gets wrong.
 */
function isAllowed(path, group) {
  const target = path || '/';

  const longest = (patterns) =>
    patterns.reduce((best, pattern) => {
      if (!matchesPattern(target, pattern)) return best;
      return pattern.length > best ? pattern.length : best;
    }, -1);

  const allowLength = longest(group.allow);
  // An empty `Disallow:` means "nothing is disallowed" and must not be treated
  // as a zero-length match on everything.
  const disallowLength = longest(group.disallow.filter(Boolean));

  if (disallowLength === -1) return true;
  return allowLength >= disallowLength;
}

/** `*` matches any run of characters; a trailing `$` anchors the end. */
function matchesPattern(path, pattern) {
  if (pattern === '') return false;

  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;

  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');

  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}
