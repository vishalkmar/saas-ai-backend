import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { env } from '../config/env.js';
import { createLogger } from './logger.js';
import { assertPublicUrl } from './url-guard.js';

const log = createLogger('page-renderer');

/**
 * Reading a page the way a browser shows it (2026-12-22).
 *
 * Many sites are an empty `<div id="root">` until JavaScript draws them: the
 * HTML a crawler downloads holds no text and no links, so the agent learned
 * nothing from them. For those pages the crawler asks a headless Chrome to open
 * the page, waits for it to settle, and reads the finished page instead.
 *
 * ## Only when needed, and only if a browser is there
 *
 * Rendering is seconds per page against milliseconds for a download, so it is
 * used only for a page whose download had almost no text. It needs Chrome or
 * Chromium on the server: `BROWSER_PATH`, or one of the usual install places.
 * Without one, crawling works as before and the crawl says why a page was thin.
 *
 * ## The browser obeys the same rules as the crawler
 *
 * A page can ask its browser to load anything — including addresses inside our
 * own network. Every request the page makes is checked with the same guard the
 * crawler uses (http/https only, public addresses only) before it is allowed;
 * images, fonts and media are never loaded at all. WebRTC is disabled so a
 * page cannot reach out over UDP. There is no profile, no cookie jar shared
 * between sites, and nothing stays open after a crawl.
 */

const CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

/** The browser this server can use, or null. */
export function browserPath() {
  if (env.BROWSER_RENDERING === 'off') return null;
  if (env.BROWSER_PATH) return existsSync(env.BROWSER_PATH) ? env.BROWSER_PATH : null;
  return CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Whether a downloaded page looks like an app shell rather than a page:
 * scripts, and next to no text.
 *
 * @param {string} html
 * @param {number} textLength  characters of readable text found in it
 */
export function looksScriptRendered(html, textLength) {
  if (textLength >= 400) return false;
  return /<script\b/i.test(html) &&
    /<(div|main|app-root)\b[^>]*\bid=["']?(root|app|__next|__nuxt|svelte|main)\b/i.test(html)
    ? true
    : /<script\b[^>]*\btype=["']module["']/i.test(html) || textLength < 80;
}

const SKIPPED = new Set([
  'image',
  'media',
  'font',
  'texttrack',
  'eventsource',
  'websocket',
  'manifest',
  'other',
]);

/**
 * The browser's profile folder for this process. Profiles left by processes
 * that crashed or were killed are removed when the next browser starts, or
 * temporary space fills a little with every crash (2026-12-22).
 */
function profileDir() {
  const root = os.tmpdir();
  const mine = `agent-renderer-${process.pid}`;
  for (const name of readdirSync(root).filter((entry) => entry.startsWith('agent-renderer-') && entry !== mine)) {
    try {
      const pid = Number(name.slice('agent-renderer-'.length));
      // Only folders of processes that are gone, or older than a day.
      const alive = Number.isInteger(pid) && pid > 0 && isAlive(pid);
      if (!alive || Date.now() - statSync(path.join(root, name)).mtimeMs > 86_400_000) {
        rmSync(path.join(root, name), { recursive: true, force: true });
      }
    } catch {
      /* in use, or already gone */
    }
  }
  return path.join(root, mine);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let shared = null;
let users = 0;
let closeTimer = null;
/**
 * One browser context per site, kept while that site is being crawled. A fresh
 * context per page re-downloaded the site's scripts every time — 9 seconds a
 * page on a typical app, against 1 with its cache warm. Contexts are never
 * shared between sites.
 */
const contexts = new Map();

async function openBrowser() {
  const executablePath = browserPath();
  if (!executablePath) return null;
  // Loaded before the check, so nothing waits between reading `shared` and setting it.
  const { default: puppeteer } = await import('puppeteer-core');
  if (!shared) {
    shared = puppeteer
      .launch({
        executablePath,
        // Our own folder, so a crash leaves something we can find and remove.
        userDataDir: profileDir(),
        headless: true,
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-sync',
          '--disable-dev-shm-usage',
          '--mute-audio',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--webrtc-ip-handling-policy=disable_non_proxied_udp',
          // A container usually runs as root, where Chrome's own sandbox cannot start.
          ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
        ],
      })
      .catch((error) => {
        shared = null;
        throw error;
      });
  }
  return shared;
}

/** Close the browser a little after the last page, so a crawl reuses it. */
function release() {
  users -= 1;
  if (users > 0) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(async () => {
    if (users > 0 || !shared) return;
    const closing = shared;
    shared = null;
    contexts.clear();
    await (await closing.catch(() => null))?.close().catch(() => {});
  }, 30_000);
  closeTimer.unref?.();
}

/**
 * Wait until the page has drawn itself: its text stops changing.
 *
 * Not "the network is idle": many sites poll for prices or chat messages and
 * never go idle, and waiting for that cost seconds on every page.
 */
async function settled(page, limitMs) {
  const until = Date.now() + limitMs;
  let last = 0;
  let drawnAt = null;
  while (Date.now() < until) {
    await new Promise((done) => {
      setTimeout(done, 300);
    });
    const length = await page.evaluate('document.body ? document.body.innerText.length : 0').catch(() => 0);
    if (length > 300) drawnAt ??= Date.now();
    // Nearly still is still: a banner typing itself out never stops changing.
    if (drawnAt && Math.abs(length - last) <= Math.max(20, last * 0.03)) return;
    // Drawn, but busy for a while: what is there is the page.
    if (drawnAt && Date.now() - drawnAt > 4000) return;
    last = length;
  }
}

/**
 * Open a page in the browser and return what it finally shows.
 *
 * @param {URL} url  already checked by the caller
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ html: string, url: URL } | null>} null when no browser is available
 */
export async function renderPage(url, { timeoutMs = env.CRAWL_TIMEOUT_MS } = {}) {
  let browser;
  try {
    browser = await openBrowser();
  } catch (error) {
    log.warn({ err: error }, 'The browser could not start; reading the plain download instead');
    return null;
  }
  if (!browser) return null;

  users += 1;
  let page;
  try {
    if (!contexts.has(url.host)) contexts.set(url.host, browser.createBrowserContext());
    const context = await contexts.get(url.host);
    page = await context.newPage();
    const checked = new Map();
    await page.setRequestInterception(true);
    page.on('request', async (request) => {
      if (request.isInterceptResolutionHandled()) return;
      if (SKIPPED.has(request.resourceType())) {
        await request.abort('blockedbyclient').catch(() => {});
        return;
      }
      try {
        const target = new URL(request.url());
        if (target.protocol === 'data:' || target.protocol === 'blob:') {
          await request.continue().catch(() => {});
          return;
        }
        const host = target.host;
        if (!checked.has(host))
          {checked.set(
            host,
            assertPublicUrl(target).then(
              () => true,
              () => false,
            ),
          );}
        if (await checked.get(host)) await request.continue().catch(() => {});
        else await request.abort('blockedbyclient').catch(() => {});
      } catch {
        await request.abort('blockedbyclient').catch(() => {});
      }
    });
    page.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));

    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    if (response && response.status() >= 400) throw new Error(`the server answered ${response.status()}`);
    await settled(page, Math.min(timeoutMs, 10_000));
    // Sections that load as they come into view: scroll down the page, then let it settle.
    await page
      .evaluate(
        `(async () => {
          for (let i = 0; i < 20; i += 1) {
            const before = window.scrollY;
            window.scrollBy(0, window.innerHeight);
            await new Promise((done) => setTimeout(done, 200));
            if (window.scrollY === before) break;
          }
          window.scrollTo(0, 0);
        })()`,
      )
      .catch(() => {});
    await settled(page, 4000);
    const html = await page.content();
    return { html, url: new URL(page.url()) };
  } finally {
    await page?.close().catch(() => {});
    release();
  }
}
