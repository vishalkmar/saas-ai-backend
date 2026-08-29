import dns from 'node:dns/promises';
import net from 'node:net';

import { isTest } from '../config/env.js';
import { ValidationError } from './errors.js';
import { createLogger } from './logger.js';

const log = createLogger('url-guard');

/**
 * Deciding whether this server is allowed to fetch a URL somebody gave it.
 *
 * ## Why this is stricter than the webhook check it replaces
 *
 * A webhook POSTs a payload to a customer's endpoint and ignores the response.
 * A crawler **fetches a page, follows the links inside it, and shows the
 * customer what it found** — so an SSRF here is not a blind request, it is a
 * read primitive with a UI attached. The classic target is a cloud instance's
 * metadata service at `169.254.169.254`, which hands out credentials to
 * anything that asks from inside the network.
 *
 * Three things follow from that, none of which a hostname regex covers:
 *
 * 1. **The name is not the address.** `evil.example.com` can have an `A` record
 *    pointing at `127.0.0.1`. Checking the string proves nothing; the DNS
 *    answer has to be checked.
 * 2. **Redirects are a second chance.** A public URL that 302s to
 *    `http://169.254.169.254/` passes any check done only on the first URL, so
 *    redirects are followed by hand and every hop is re-checked.
 * 3. **Links found in a page are attacker-controlled.** Every URL the crawler
 *    discovers goes through the same gate as the one the customer typed.
 *
 * ## What is not covered
 *
 * A DNS rebind between the check and the connection — the name resolving to a
 * public address when validated and a private one microseconds later — is not
 * prevented here. Closing that needs the socket pinned to the address that was
 * validated, which Node's fetch does not expose. The window is small and the
 * mitigation is noted rather than pretended away.
 */

/** Ranges that must never be reachable from a URL a customer supplied. */
const BLOCKED_V4 = [
  { cidr: '0.0.0.0/8', why: 'this host' },
  { cidr: '10.0.0.0/8', why: 'private network' },
  { cidr: '100.64.0.0/10', why: 'carrier-grade NAT' },
  { cidr: '127.0.0.0/8', why: 'loopback' },
  { cidr: '169.254.0.0/16', why: 'link-local, including cloud metadata' },
  { cidr: '172.16.0.0/12', why: 'private network' },
  { cidr: '192.0.0.0/24', why: 'IETF protocol assignments' },
  { cidr: '192.168.0.0/16', why: 'private network' },
  { cidr: '198.18.0.0/15', why: 'benchmarking' },
  { cidr: '224.0.0.0/4', why: 'multicast' },
  { cidr: '240.0.0.0/4', why: 'reserved' },
];

/**
 * Hostnames that resolve inside a private network by convention, and the
 * cloud-metadata names that are the whole point of an SSRF attempt.
 */
const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * A test-only escape hatch for the loopback rule.
 *
 * The crawler's integration tests run against a real `http.Server` on
 * `127.0.0.1`, because the things most likely to be wrong — redirects, content
 * types, robots.txt being fetched at all — are exactly what a mocked `fetch`
 * would define away. That server is, unavoidably, on loopback.
 *
 * This is deliberately not a driver seam or an environment variable. It is off
 * by default, it **throws** outside the test environment, and its name is
 * unpleasant enough that nobody will reach for it by accident. The guard's own
 * unit tests never enable it, so the real classification is still under test.
 */
let loopbackAllowedForTests = false;

export function __allowLoopbackForTests(value = true) {
  if (!isTest) {
    throw new Error('__allowLoopbackForTests is a test seam and must never be used outside tests.');
  }
  loopbackAllowedForTests = Boolean(value);
}

export class BlockedUrlError extends ValidationError {
  constructor(url, reason) {
    super({ url: String(url) }, `That address cannot be fetched from here (${reason}).`);
    this.name = 'BlockedUrlError';
  }
}

/**
 * Scheme and hostname checks, without touching the network.
 *
 * Cheap enough to run on every link a page contains, before any of them costs a
 * DNS lookup.
 *
 * @param {string|URL} value
 * @returns {URL}
 */
export function assertAllowedUrl(value) {
  let url;
  try {
    url = value instanceof URL ? value : new URL(String(value));
  } catch {
    throw new ValidationError({ url: String(value) }, 'That is not a valid URL.');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    // `file:`, `gopher:` and `ftp:` are the classic SSRF escalations; anything
    // that is not the web is simply not a page.
    throw new BlockedUrlError(url, 'only http and https are fetched');
  }

  // Credentials in a URL are a redirect-laundering trick as often as a genuine
  // login, and nothing this crawler fetches should need them.
  if (url.username || url.password) {
    throw new BlockedUrlError(url, 'a URL with credentials in it is not fetched');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  const nameIsBlocked = BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (nameIsBlocked && !(loopbackAllowedForTests && host === 'localhost')) {
    throw new BlockedUrlError(url, 'private or link-local name');
  }

  // A literal address skips DNS entirely, so it is checked here.
  if (net.isIP(host)) {
    const verdict = classifyAddress(host);
    if (verdict) throw new BlockedUrlError(url, verdict);
  }

  return url;
}

/**
 * The full check, including what the name resolves to.
 *
 * @param {string|URL} value
 * @returns {Promise<URL>}
 */
export async function assertPublicUrl(value) {
  const url = assertAllowedUrl(value);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIP(host)) return url;

  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    // A name that does not resolve is a broken link, not an attack. It is
    // reported as such so a customer with a typo gets a useful message.
    throw new ValidationError({ url: String(value) }, 'That address could not be found.');
  }

  if (addresses.length === 0) {
    throw new ValidationError({ url: String(value) }, 'That address could not be found.');
  }

  /*
   * *Every* answer must be public, not merely the first.
   *
   * A name with both a public and a private record would otherwise pass the
   * check and then connect to whichever the resolver returned at connect time.
   */
  for (const { address } of addresses) {
    const verdict = classifyAddress(address);
    if (verdict) {
      log.warn({ host, address, verdict }, 'Refused a URL that resolves to a blocked address');
      throw new BlockedUrlError(url, verdict);
    }
  }

  return url;
}

/**
 * @param {string} address
 * @returns {string|null} why it is blocked, or null if it is fine
 */
export function classifyAddress(address) {
  const version = net.isIP(address);

  if (loopbackAllowedForTests && isLoopbackLiteral(address)) return null;

  if (version === 4) return classifyV4(address);
  if (version === 6) return classifyV6(address);
  return 'unrecognised address';
}

function classifyV4(address) {
  const value = ipv4ToInt(address);
  if (value === null) return 'unrecognised address';

  for (const { cidr, why } of BLOCKED_V4) {
    const [base, bits] = cidr.split('/');
    const mask = bits === '0' ? 0 : (-1 << (32 - Number(bits))) >>> 0;
    if ((value & mask) >>> 0 === (ipv4ToInt(base) & mask) >>> 0) return why;
  }

  if (value === 0xffffffff) return 'broadcast';
  return null;
}

function classifyV6(address) {
  const groups = expandV6(address.toLowerCase());
  if (!groups) return 'unrecognised address';

  /*
   * IPv4-mapped addresses are the standard way to smuggle a v4 address past a
   * v6 check, and they cannot be caught by matching the text: the URL parser
   * rewrites `::ffff:127.0.0.1` as `::ffff:7f00:1`, so a regex looking for
   * dotted quads sees nothing. Expanding to sixteen bits per group and reading
   * the last two as the v4 address catches every spelling of it.
   */
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  if (isV4Mapped && !(groups[6] === 0 && groups[7] <= 1)) {
    const v4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
    return classifyV4(v4);
  }

  if (groups.every((g) => g === 0)) return 'unspecified address';
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'loopback';

  // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return 'unique-local address';
  if ((first & 0xffc0) === 0xfe80) return 'link-local address';
  if ((first & 0xff00) === 0xff00) return 'multicast';

  return null;
}

/**
 * `2001:db8::1` → eight 16-bit numbers.
 *
 * Written out because every check above needs the bits, not the text — and the
 * same address has many spellings.
 *
 * @returns {number[]|null}
 */
function expandV6(address) {
  // A trailing dotted quad (`::ffff:127.0.0.1`) becomes two hex groups first.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  let text = address;

  if (dotted) {
    const value = ipv4ToInt(dotted[2]);
    if (value === null) return null;
    text = `${dotted[1]}${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}`;
  }

  const [head, tail, ...rest] = text.split('::');
  if (rest.length > 0) return null; // more than one `::` is not an address

  const parse = (part) =>
    part
      ? part.split(':').map((group) => {
          const value = parseInt(group, 16);
          return Number.isNaN(value) ? null : value;
        })
      : [];

  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  if ([...left, ...right].some((value) => value === null || value > 0xffff)) return null;

  if (tail === undefined) return left.length === 8 ? left : null;

  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;

  return [...left, ...Array(missing).fill(0), ...right];
}

/** Only the loopback ranges, never the private or link-local ones. */
function isLoopbackLiteral(address) {
  return address === '::1' || /^127./.test(address);
}

function ipv4ToInt(address) {
  const parts = address.split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/**
 * `fetch`, with every redirect hop re-validated.
 *
 * Node's `fetch` follows redirects itself and would do so straight past the
 * check above — a public URL that 302s to the metadata service is the whole
 * attack. `redirect: 'manual'` puts the loop here, where each `Location` goes
 * through `assertPublicUrl` before it is followed.
 *
 * @param {string|URL} target
 * @param {object} [options]
 * @param {number} [options.maxRedirects]
 * @param {number} [options.timeoutMs]
 * @param {Record<string,string>} [options.headers]
 * @param {number} [options.maxBytes]  refuse a body larger than this
 * @returns {Promise<{ response: Response, url: URL, redirects: string[] }>}
 */
export async function guardedFetch(
  target,
  { maxRedirects = 5, timeoutMs = 15_000, headers = {}, maxBytes } = {},
) {
  let url = await assertPublicUrl(target);
  const redirects = [];

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetch(url, {
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const isRedirect = response.status >= 300 && response.status < 400 && response.headers.get('location');
    if (!isRedirect) {
      if (maxBytes) assertWithinSize(response, maxBytes, url);
      return { response, url, redirects };
    }

    // Cancel the redirect's own (usually empty) body rather than leaving the
    // socket to be collected.
    await response.body?.cancel().catch(() => {});

    const next = new URL(response.headers.get('location'), url);
    redirects.push(next.href);
    url = await assertPublicUrl(next);
  }

  throw new ValidationError({ url: String(target) }, 'That address redirects too many times.');
}

/**
 * Refuse a response that declares itself too large.
 *
 * `Content-Length` is a claim and may be absent, so callers still have to cap
 * what they actually read. This is the cheap check that avoids downloading a
 * gigabyte to find out it was a gigabyte.
 */
function assertWithinSize(response, maxBytes, url) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ValidationError(
      { url: url.href, maxBytes },
      `That page is larger than the ${Math.round(maxBytes / 1024)}KB we will read.`,
    );
  }
}

/**
 * Read a response body, stopping at a byte ceiling.
 *
 * A server that lies about `Content-Length`, or omits it, can otherwise stream
 * until the worker runs out of memory.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
export async function readCapped(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);

  const chunks = [];
  let total = 0;

  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new ValidationError(
        { maxBytes },
        `That page is larger than the ${Math.round(maxBytes / 1024)}KB we will read.`,
      );
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}
