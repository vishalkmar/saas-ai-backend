import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseRobots } from '../../src/lib/robots.js';
import { assertAllowedUrl, assertPublicUrl, classifyAddress } from '../../src/lib/url-guard.js';
import { extractLinks, htmlToBlocks, parseHtml } from '../../src/parsers/html.parser.js';
import { ParseError } from '../../src/parsers/parse-error.js';

/**
 * Phase 16, module 16.07 — the crawler's edges.
 *
 * The three things here fail in three different ways, and only one of them is
 * loud:
 *
 * 1. **The SSRF guard**, which fails by fetching something it should not — and
 *    then showing the customer what it found, because a crawler returns its
 *    result. Nothing errors; there is simply a page of cloud credentials in
 *    somebody's knowledge base.
 * 2. **robots.txt**, which fails by crawling where a site asked us not to. The
 *    complaint arrives days later, at us rather than at the customer.
 * 3. **Content extraction**, which fails quietly by indexing forty copies of a
 *    navigation menu that then outrank the real content.
 */

// =============================================================================
//  SSRF
// =============================================================================

describe('the URL guard: what is refused before any request', () => {
  it('refuses anything that is not http or https', () => {
    // `file:` is the classic escalation — a URL that reads the server's disk.
    for (const url of ['file:///etc/passwd', 'gopher://x/', 'ftp://x/', 'data:text/html,x']) {
      expect(() => assertAllowedUrl(url)).toThrow(/http and https/i);
    }
  });

  it('refuses loopback and private literals', () => {
    const blocked = [
      'http://127.0.0.1/',
      'http://127.1.2.3/',
      'http://10.0.0.5/',
      'http://192.168.1.1/',
      'http://172.16.4.4/',
      'http://[::1]/',
    ];
    for (const url of blocked) expect(() => assertAllowedUrl(url)).toThrow(/cannot be fetched/i);
  });

  it('refuses the cloud metadata address specifically', () => {
    // 169.254.169.254 hands out credentials to anything that asks from inside
    // the network. It is the reason this guard exists.
    expect(() => assertAllowedUrl('http://169.254.169.254/latest/meta-data/')).toThrow(
      /link-local|metadata/i,
    );
    expect(() => assertAllowedUrl('http://metadata.google.internal/')).toThrow(/cannot be fetched/i);
  });

  it('refuses a v4 address smuggled inside a v6 one', () => {
    // `::ffff:127.0.0.1` is loopback wearing a v6 costume, and a check that only
    // pattern-matches v6 prefixes lets it through.
    expect(() => assertAllowedUrl('http://[::ffff:127.0.0.1]/')).toThrow(/cannot be fetched/i);
  });

  it('refuses carrier-grade NAT and benchmarking ranges', () => {
    expect(classifyAddress('100.64.0.1')).toMatch(/NAT/i);
    expect(classifyAddress('198.18.0.1')).toMatch(/benchmark/i);
    expect(classifyAddress('0.0.0.0')).toBeTruthy();
  });

  it('refuses a URL carrying credentials', () => {
    // Credentials in a URL are a redirect-laundering trick more often than a
    // genuine login, and no page this crawler fetches needs them.
    expect(() => assertAllowedUrl('http://user:pass@example.com/')).toThrow(/credentials/i);
  });

  it('allows an ordinary public address', () => {
    expect(assertAllowedUrl('https://example.com/docs').href).toBe('https://example.com/docs');
    expect(classifyAddress('93.184.216.34')).toBeNull();
    expect(classifyAddress('2606:2800:220:1::1')).toBeNull();
  });
});

describe('the URL guard: what the name resolves to', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a public name whose DNS answer is private', async () => {
    /*
     * The attack a hostname regex cannot see: `evil.example.com` with an A
     * record pointing at 127.0.0.1. The string is fine; the address is not.
     */
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);

    await expect(assertPublicUrl('https://evil.example.com/')).rejects.toThrow(/cannot be fetched/i);
  });

  it('refuses when only one of several answers is private', async () => {
    // A name with both records would otherwise pass and then connect to
    // whichever the resolver happened to hand back.
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ]);

    await expect(assertPublicUrl('https://mixed.example.com/')).rejects.toThrow(/cannot be fetched/i);
  });

  it('reports a name that does not resolve as a broken address, not an attack', async () => {
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockRejectedValue(new Error('ENOTFOUND'));

    // A customer with a typo should get a message about their typo.
    await expect(assertPublicUrl('https://nope.example.com/')).rejects.toThrow(/could not be found/i);
  });

  it('allows a name that resolves publicly', async () => {
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

    await expect(assertPublicUrl('https://example.com/docs')).resolves.toBeInstanceOf(URL);
  });
});

// =============================================================================
//  robots.txt
// =============================================================================

describe('robots.txt', () => {
  it('allows everything when there are no rules', () => {
    expect(parseRobots('').allows('/anything')).toBe(true);
  });

  it('honours a wildcard group', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /private\n');

    expect(rules.allows('/private/thing')).toBe(false);
    expect(rules.allows('/public')).toBe(true);
  });

  it('prefers a group naming us over the wildcard', () => {
    // Naming the crawler is the whole point of having a name: a site that wants
    // to allow us specifically can.
    const rules = parseRobots(
      'User-agent: *\nDisallow: /\n\nUser-agent: AgentPlatformBot\nDisallow: /admin\n',
    );

    expect(rules.allows('/docs')).toBe(true);
    expect(rules.allows('/admin/users')).toBe(false);
  });

  it('lets the longest match win, not the first', () => {
    /*
     * The 1994 draft says first-match; nobody has behaved that way for twenty
     * years, and sites are written expecting longest-match. First-match here
     * would block the public subtree the site explicitly opened.
     */
    const rules = parseRobots('User-agent: *\nDisallow: /docs\nAllow: /docs/public\n');

    expect(rules.allows('/docs/internal')).toBe(false);
    expect(rules.allows('/docs/public/guide')).toBe(true);
  });

  it('treats an empty Disallow as allowing everything', () => {
    // `Disallow:` with no value means "nothing is disallowed" — read as a
    // zero-length prefix it would match every path and block the site.
    expect(parseRobots('User-agent: *\nDisallow:\n').allows('/anything')).toBe(true);
  });

  it('understands wildcards and end-anchors in a path', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp/*/cache\n');

    expect(rules.allows('/files/report.pdf')).toBe(false);
    expect(rules.allows('/files/report.pdf.html')).toBe(true);
    expect(rules.allows('/tmp/abc/cache')).toBe(false);
  });

  it('caps a crawl delay a site asks for', () => {
    // Honouring a five-minute delay literally would mean one page every five
    // minutes; the request is respected, its magnitude is bounded.
    expect(parseRobots('User-agent: *\nCrawl-delay: 2\n').crawlDelayMs).toBe(2000);
    expect(parseRobots('User-agent: *\nCrawl-delay: 300\n').crawlDelayMs).toBe(10_000);
  });

  it('ignores comments and collects sitemaps', () => {
    const rules = parseRobots(
      '# a comment\nSitemap: https://x.test/sitemap.xml\nUser-agent: *\nDisallow: /a\n',
    );

    expect(rules.sitemaps).toEqual(['https://x.test/sitemap.xml']);
    expect(rules.allows('/a')).toBe(false);
  });

  it('starts a new group when a User-agent follows a rule', () => {
    // Two groups, not one with both agents: a blank line is not required
    // between them and plenty of sites omit it.
    const rules = parseRobots('User-agent: Other\nDisallow: /\nUser-agent: *\nAllow: /\n');
    expect(rules.allows('/docs')).toBe(true);
  });
});

// =============================================================================
//  HTML extraction
// =============================================================================

describe('reading a page', () => {
  /*
   * The article text only. Since 2026-12-10 a parsed page also carries a
   * "Page structure" section (its links, buttons, forms) and its HTML source,
   * which keep the navigation on purpose; these tests are about the prose.
   */
  const article = (parsed) =>
    parsed.blocks.filter(
      (b) => b.kind !== 'code' && b.text !== 'Page structure' && !String(b.section ?? '').endsWith('Page structure'),
    );
  const page = (body, head = '') =>
    `<!doctype html><html lang="en"><head><title>Acme Docs</title>${head}</head><body>${body}</body></html>`;

  it('drops navigation, scripts and the cookie banner', async () => {
    const html = page(`
      <nav><a href="/a">Home</a><a href="/b">Pricing</a></nav>
      <header>Acme</header>
      <script>window.tracking = 1;</script>
      <main><h1>Refunds</h1><p>Returns are accepted within 30 days.</p></main>
      <footer>© Acme 2026</footer>
    `);

    const parsed = await parseHtml(html, { url: 'https://acme.test/refunds' });
    const text = article(parsed)
      .map((b) => b.text)
      .join(' ');

    /*
     * The same nav appears on every page of a site. Left in, forty crawled
     * pages produce forty near-identical passages that compete with real
     * content for every retrieval.
     */
    expect(text).toContain('Returns are accepted within 30 days');
    expect(text).not.toContain('Pricing');
    expect(text).not.toContain('window.tracking');
    expect(text).not.toContain('© Acme 2026');
  });

  it('prefers the container the page nominates', async () => {
    const html = page('<div>Sidebar junk</div><main><p>The actual article.</p></main>');
    const parsed = await parseHtml(html, {});

    expect(article(parsed).map((b) => b.text)).toEqual(['The actual article.']);
  });

  it('keeps heading structure so passages get a section path', async () => {
    const html = page('<main><h1>Refunds</h1><h2>Exceptions</h2><p>Damaged goods have no limit.</p></main>');
    const parsed = await parseHtml(html, {});

    expect(article(parsed).at(-1).section).toBe('Refunds › Exceptions');
  });

  it('takes its title from og:title when the page provides one', async () => {
    const html = page('<main><p>x</p></main>', '<meta property="og:title" content="Refund Policy">');
    expect((await parseHtml(html, {})).title).toBe('Refund Policy');
  });

  it('keeps table rows apart', async () => {
    const html = page(
      '<main><table><tr><td>Plan</td><td>Price</td></tr><tr><td>Starter</td><td>999</td></tr></table></main>',
    );
    const parsed = await parseHtml(html, {});

    expect(article(parsed).map((b) => b.text)).toEqual(['Plan | Price', 'Starter | 999']);
  });

  it('keeps the line structure of a code sample', async () => {
    // Collapsed onto one line, a code sample is one nobody can use.
    const html = page('<main><pre>npm install<br>npm start</pre></main>');
    const parsed = await parseHtml(html, {});

    expect(parsed.blocks[0].text).toContain('\n');
  });

  it('falls back to the body when a page has no block elements', async () => {
    const parsed = await parseHtml(page('<div>Just some text in a div.</div>'), {});
    expect(parsed.blocks.map((b) => b.text).join(' ')).toContain('Just some text in a div');
  });

  it('says so when a page renders its content with JavaScript', async () => {
    // An empty shell is the commonest crawl disappointment, and "no text found"
    // sends somebody looking for a bug rather than at their own page.
    await expect(parseHtml(page('<div id="root"></div><script>render()</script>'), {})).rejects.toThrow(
      /JavaScript/i,
    );
  });

  it('refuses an empty document', async () => {
    await expect(parseHtml('   ', {})).rejects.toThrow(ParseError);
  });

  it('decodes entities rather than indexing them', async () => {
    const parsed = await parseHtml(page('<main><p>Tom &amp; Jerry &lt;3</p></main>'), {});
    expect(parsed.blocks[0].text).toBe('Tom & Jerry <3');
  });

  it('handles unclosed tags without giving up on the page', async () => {
    // Real pages are malformed constantly; a strict parser refuses them
    // outright, which turns a slightly broken page into no page at all.
    const parsed = await parseHtml('<html><body><p>One<p>Two</body></html>', {});
    expect(parsed.blocks.length).toBeGreaterThan(0);
  });
});

describe('finding links', () => {
  it('resolves relative links against the page', () => {
    const links = extractLinks('<a href="/b">b</a><a href="c">c</a>', 'https://x.test/docs/a');

    expect(links).toContain('https://x.test/b');
    expect(links).toContain('https://x.test/docs/c');
  });

  it('treats a fragment as the same page', () => {
    // `/docs#pricing` and `/docs` are one page; crawling both fetches it twice
    // and indexes it twice.
    const links = extractLinks('<a href="/docs#pricing">x</a><a href="/docs">y</a>', 'https://x.test/');
    expect(links).toEqual(['https://x.test/docs']);
  });

  it('ignores things that are not pages', () => {
    const links = extractLinks(
      '<a href="mailto:a@b.test">m</a><a href="javascript:void(0)">j</a><a href="tel:123">t</a>',
      'https://x.test/',
    );
    expect(links).toEqual([]);
  });

  it('does not choke on a malformed href', () => {
    const links = extractLinks('<a href="http://[not a url">x</a><a href="/ok">y</a>', 'https://x.test/');
    expect(links).toEqual(['https://x.test/ok']);
  });
});

describe('htmlToBlocks', () => {
  it('is what the crawler uses per page, and returns blocks rather than a document', () => {
    const blocks = htmlToBlocks('<main><h2>Title</h2><p>Body.</p></main>');
    expect(blocks).toEqual([
      { kind: 'heading', level: 2, text: 'Title' },
      { kind: 'paragraph', text: 'Body.' },
    ]);
  });
});
