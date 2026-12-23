import http from 'node:http';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { forgetRobots } from '../../src/lib/robots.js';
import { __allowLoopbackForTests } from '../../src/lib/url-guard.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { runCrawlRefresh, nextRefreshFrom } from '../../src/services/crawl.service.js';
import { runIngestionJob } from '../../src/services/ingestion.service.js';
import '../../src/services/parsing.service.js';
import '../../src/services/embedding.service.js';
import { versionData } from '../helpers/plan-version.js';

/*
 * The pipeline's last stage is EMBEDDING, so a document is not finished until
 * it has vectors. Provider credentials are blanked for the whole suite, so the
 * provider is replaced rather than removed — see tests/helpers/fake-embeddings.js.
 */
vi.mock('../../src/lib/embeddings.js', async () => {
  const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
  return fakeEmbeddingModule();
});

/**
 * Phase 16 — crawling, against a real HTTP server.
 *
 * The site under test is a genuine `http.Server` on a loopback port rather than
 * a mocked `fetch`. That is a deliberate trade: mocking fetch would test the
 * code's idea of HTTP, and the things most likely to be wrong here — redirects,
 * content types, status codes, robots.txt being fetched at all — are exactly
 * the parts a mock would define away.
 *
 * The cost is that the SSRF guard has to be relaxed for the fixture, since the
 * test server *is* on loopback. It is stubbed at the narrowest possible point
 * (the DNS/address check) so everything else — scheme, credentials, redirect
 * re-validation, content type — still runs for real.
 */

/** The fixture site. Paths map to `[status, contentType, body]`. */
const site = vi.hoisted(() => ({ routes: new Map(), hits: [] }));

/*
 * The fixture server is on loopback, which the guard blocks — correctly. The
 * seam is narrow on purpose: it permits 127.0.0.1 and nothing else, so private
 * ranges, link-local, the metadata address, non-http schemes and credentialled
 * URLs are all still enforced, including on every redirect hop.
 */
__allowLoopbackForTests(true);

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let server;
let origin;
let plan;
let planVersion;
let tenant;
let owner;
let agent;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
});

const page = (title, body) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;

/** Add a website source and run its crawl to completion. */
async function crawl(token, body) {
  const created = await as(token)
    .post('/v1/tenant/websites')
    .send({ agentId: agent.id, ...body });
  if (created.status !== 201) return { created, outcome: null };

  const outcome = await runIngestionJob(created.body.data.jobId);
  return { created, outcome, dataSourceId: created.body.data.dataSource.id };
}

const readSource = (id) => runAsSystem('read source', () => prisma.dataSource.findUnique({ where: { id } }));

const readChunks = (dataSourceId) =>
  runAsSystem('read chunks', () =>
    prisma.knowledgeChunk.findMany({ where: { dataSourceId }, orderBy: { chunkIndex: 'asc' } }),
  );

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, origin);
    site.hits.push(url.pathname);

    const route = site.routes.get(url.pathname);
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body>Not found</body></html>');
      return;
    }

    const [status, contentType, body] = route;
    const headers = { 'content-type': contentType };
    if (status >= 300 && status < 400) headers.location = body;

    res.writeHead(status, headers);
    res.end(status >= 300 && status < 400 ? '' : body);
  });

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;

  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('crawl fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `crawl-plan-${suffix}`, name: 'Crawl Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        maxDataSources: 100,
        storageMbQuota: 50,
        features: {},
      }), include: { limits: true },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `crawl-co-${suffix}`,
        name: 'Crawl Co',
        status: 'ACTIVE',
        contactEmail: `crawl-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);

    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: planVersion.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });

    agent = await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Crawl Agent', slug: 'crawl-agent' },
    });

    owner = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `crawl-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Cra',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  __allowLoopbackForTests(false);
  await new Promise((resolve) => {
    server.close(resolve);
  });
  await runAsSystem('crawl teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(async () => {
  site.routes.clear();
  site.hits.length = 0;
  forgetRobots();

  // No robots.txt by default, which means no rules.
  site.routes.set('/robots.txt', [404, 'text/plain', '']);

  await runAsSystem('reset between tests', async () => {
    await prisma.knowledgeChunk.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.ingestionJob.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.dataSource.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================

describe('crawling one page', () => {
  it('reads it and stores passages', async () => {
    site.routes.set('/docs', [
      200,
      'text/html',
      page('Refunds', '<h1>Refunds</h1><p>Returns are accepted within 30 days of delivery.</p>'),
    ]);

    const token = await login(owner.email);
    const { outcome, dataSourceId } = await crawl(token, { url: `${origin}/docs`, depth: 0 });

    expect(outcome.outcome).toBe('succeeded');

    const source = await readSource(dataSourceId);
    // The end of the pipeline. Phases 13–16 each moved this forward; Phase 17
    // registered the last stage, so INDEXED is now where a finished source rests.
    expect(source.status).toBe('INDEXED');
    expect(source.metadata.parsed.pageCount ?? source.metadata.parsed.blockCount).toBeGreaterThan(0);

    const chunks = await readChunks(dataSourceId);
    expect(chunks.map((c) => c.content).join(' ')).toContain('30 days of delivery');
  });

  it('does not follow links at depth 0', async () => {
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>Start.</p><a href="/other">Other</a>')]);
    site.routes.set('/other', [200, 'text/html', page('Other', '<p>Should not be read.</p>')]);

    const token = await login(owner.email);
    await crawl(token, { url: `${origin}/docs`, depth: 0 });

    expect(site.hits).not.toContain('/other');
  });
});

describe('crawling a site', () => {
  const threePages = () => {
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', '<p>Home.</p><a href="/a">A</a><a href="/b">B</a>'),
    ]);
    site.routes.set('/a', [200, 'text/html', page('Page A', '<p>Content about refunds.</p>')]);
    site.routes.set('/b', [200, 'text/html', page('Page B', '<p>Content about shipping.</p>')]);
  };

  it('follows links to the configured depth', async () => {
    threePages();

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1 });

    const chunks = (await readChunks(dataSourceId)).map((c) => c.content).join(' ');
    expect(chunks).toContain('refunds');
    expect(chunks).toContain('shipping');
  });

  it('names the page each passage came from', async () => {
    threePages();

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1 });

    // Each page heads its own section, so a citation can say which page said
    // it rather than only naming the site.
    const sections = (await readChunks(dataSourceId)).map((c) => c.section);
    expect(sections.some((s) => s?.includes('Page A'))).toBe(true);
  });

  it('stops at the page limit and says so', async () => {
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', `<p>Home.</p>${[1, 2, 3, 4, 5].map((n) => `<a href="/p${n}">P${n}</a>`).join('')}`),
    ]);
    for (const n of [1, 2, 3, 4, 5]) {
      site.routes.set(`/p${n}`, [200, 'text/html', page(`P${n}`, `<p>Page number ${n} content.</p>`)]);
    }

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1, maxPages: 3 });

    const source = await readSource(dataSourceId);
    // A site with a calendar widget generates infinite URLs; the cap is what
    // stops the crawl rather than the disk filling.
    expect(source.metadata.parsed.warnings.join(' ')).toMatch(/Stopped at 3 pages/);
  });

  it('does not leave the host by default', async () => {
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', '<p>Home.</p><a href="https://elsewhere.test/page">Elsewhere</a>'),
    ]);

    const token = await login(owner.email);
    await crawl(token, { url: `${origin}/`, depth: 1 });

    // Following it would mean crawling somebody the customer has no
    // relationship with, from our IP address.
    // robots.txt and the sitemap (2026-12-10) are the site's own files, not pages.
    expect(site.hits.filter((path) => !['/robots.txt', '/sitemap.xml', '/sitemap_index.xml'].includes(path))).toEqual([
      '/',
    ]);
  });

  it('fetches each page once however many times it is linked', async () => {
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', '<a href="/a">A</a><a href="/a/">A again</a><a href="/a#x">A anchor</a><p>Home.</p>'),
    ]);
    site.routes.set('/a', [200, 'text/html', page('A', '<p>Only once.</p>')]);

    const token = await login(owner.email);
    await crawl(token, { url: `${origin}/`, depth: 1 });

    expect(site.hits.filter((path) => path === '/a')).toHaveLength(1);
  });
});

describe('edge cases a real site produces', () => {
  it('follows a redirect and reads where it lands', async () => {
    site.routes.set('/old', [301, 'text/html', '/new']);
    site.routes.set('/new', [200, 'text/html', page('New', '<p>The page moved here.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/old`, depth: 0 });

    expect((await readChunks(dataSourceId)).map((c) => c.content).join(' ')).toContain('moved here');
  });

  it('skips a link that is not a web page', async () => {
    site.routes.set('/', [200, 'text/html', page('Home', '<p>Home.</p><a href="/report">Report</a>')]);
    site.routes.set('/report', [200, 'application/pdf', '%PDF-1.4']);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1 });

    // A PDF is not a page. The customer can upload the file itself; guessing
    // would put a binary through an HTML parser.
    const source = await readSource(dataSourceId);
    expect(source.metadata.parsed.warnings.join(' ')).toMatch(/not a web page|application\/pdf/i);
  });

  it('carries on past a broken link', async () => {
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', '<p>Home.</p><a href="/gone">Gone</a><a href="/ok">OK</a>'),
    ]);
    site.routes.set('/ok', [200, 'text/html', page('OK', '<p>This one works fine.</p>')]);
    // `/gone` is absent, so the server answers 404.

    const token = await login(owner.email);
    const { outcome, dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1 });

    expect(outcome.outcome).toBe('succeeded');
    expect((await readChunks(dataSourceId)).map((c) => c.content).join(' ')).toContain('works fine');
  });

  it('fails with something actionable when the first page cannot be read', async () => {
    site.routes.set('/missing', [500, 'text/html', 'boom']);

    const token = await login(owner.email);
    const { outcome, dataSourceId } = await crawl(token, { url: `${origin}/missing`, depth: 0 });

    expect(outcome.outcome).toBe('dead');
    const source = await readSource(dataSourceId);
    expect(source.statusMessage).toMatch(/No pages could be read/i);
    expect(source.statusMessage).toMatch(/500/);
  });
});

describe('robots.txt is obeyed', () => {
  it('refuses to add a site that disallows the address', async () => {
    site.routes.set('/robots.txt', [200, 'text/plain', 'User-agent: *\nDisallow: /private\n']);
    site.routes.set('/private/docs', [200, 'text/html', page('Private', '<p>Secret.</p>')]);

    const token = await login(owner.email);
    const res = await as(token)
      .post('/v1/tenant/websites')
      .send({ agentId: agent.id, url: `${origin}/private/docs`, depth: 0 });

    // Refused at the door, with the reason, rather than crawled and then
    // apologised for.
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/robots\.txt/i);
    expect(site.hits).not.toContain('/private/docs');
  });

  it('skips a disallowed page found while crawling', async () => {
    site.routes.set('/robots.txt', [200, 'text/plain', 'User-agent: *\nDisallow: /admin\n']);
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', '<p>Home.</p><a href="/admin">Admin</a><a href="/ok">OK</a>'),
    ]);
    site.routes.set('/admin', [200, 'text/html', page('Admin', '<p>Should not be read.</p>')]);
    site.routes.set('/ok', [200, 'text/html', page('OK', '<p>Perfectly public.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1 });

    expect(site.hits).not.toContain('/admin');
    expect((await readChunks(dataSourceId)).map((c) => c.content).join(' ')).toContain('Perfectly public');
  });

  it('treats a 5xx on robots.txt as the whole site being off-limits', async () => {
    /*
     * The standard's reading, and the right one: a site that is struggling is
     * the last one to start crawling.
     */
    site.routes.set('/robots.txt', [503, 'text/plain', 'unavailable']);
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>Content.</p>')]);

    const token = await login(owner.email);
    const res = await as(token)
      .post('/v1/tenant/websites')
      .send({ agentId: agent.id, url: `${origin}/docs`, depth: 0 });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not accepting crawlers/i);
  });

  it('reads robots.txt once for a whole crawl, not once per page', async () => {
    site.routes.set('/robots.txt', [200, 'text/plain', 'User-agent: *\nAllow: /\n']);
    site.routes.set('/', [
      200,
      'text/html',
      page('Home', '<a href="/a">A</a><a href="/b">B</a><p>Home.</p>'),
    ]);
    site.routes.set('/a', [200, 'text/html', page('A', '<p>Page A.</p>')]);
    site.routes.set('/b', [200, 'text/html', page('B', '<p>Page B.</p>')]);

    const token = await login(owner.email);
    await crawl(token, { url: `${origin}/`, depth: 1 });

    // Re-fetching it per page is itself the rudeness the file exists to
    // prevent. One fetch here is for the `addWebsite` check; the crawl reuses
    // the cached answer.
    expect(site.hits.filter((path) => path === '/robots.txt').length).toBeLessThanOrEqual(1);
  });
});

describe('pasted HTML', () => {
  it('is read without fetching anything', async () => {
    const token = await login(owner.email);

    const created = await as(token)
      .post('/v1/tenant/html')
      .send({
        agentId: agent.id,
        title: 'Internal wiki page',
        html: page('Wiki', '<h1>Escalation</h1><p>Ring the on-call engineer before paging the CTO.</p>'),
      });

    expect(created.status).toBe(201);
    await runIngestionJob(created.body.data.jobId);

    const chunks = await readChunks(created.body.data.dataSource.id);
    // The escape hatch for a page behind a login, or one that renders with
    // JavaScript this crawler does not run.
    expect(chunks.map((c) => c.content).join(' ')).toContain('on-call engineer');
    expect(site.hits).toEqual([]);
  });

  it('refuses empty markup', async () => {
    const token = await login(owner.email);
    const res = await as(token).post('/v1/tenant/html').send({ agentId: agent.id, title: 'Empty', html: '' });

    expect(res.status).toBe(422);
  });
});

describe('re-crawling', () => {
  it('replaces the passages rather than adding to them', async () => {
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>The old policy was fourteen days.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/docs`, depth: 0 });

    const before = await readChunks(dataSourceId);
    expect(before.map((c) => c.content).join(' ')).toContain('fourteen days');

    // The site changes, which is the whole reason a website is re-read.
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>The new policy is thirty days.</p>')]);

    const again = await as(token).post(`/v1/tenant/data-sources/${dataSourceId}/recrawl`);
    expect(again.status).toBe(200);
    await runIngestionJob(again.body.data.jobId);

    const after = (await readChunks(dataSourceId)).map((c) => c.content).join(' ');
    expect(after).toContain('thirty days');
    // Appending would leave the agent quoting a policy the site no longer has.
    expect(after).not.toContain('fourteen days');
  });

  it('refuses to re-crawl something that is not a website', async () => {
    const token = await login(owner.email);
    const created = await as(token)
      .post('/v1/tenant/html')
      .send({ agentId: agent.id, title: 'Pasted', html: page('X', '<p>Some pasted content here.</p>') });

    const res = await as(token).post(`/v1/tenant/data-sources/${created.body.data.dataSource.id}/recrawl`);
    expect(res.status).toBe(409);
  });

  it('schedules the next refresh when one is set', async () => {
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>Content.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, {
      url: `${origin}/docs`,
      depth: 0,
      refreshInterval: 'daily',
    });

    const source = await readSource(dataSourceId);
    expect(source.refreshInterval).toBe('daily');
    expect(source.nextRefreshAt).toBeInstanceOf(Date);
    expect(source.nextRefreshAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('can be turned on and off after the fact', async () => {
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>Content.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/docs`, depth: 0 });

    const on = await as(token)
      .patch(`/v1/tenant/data-sources/${dataSourceId}/refresh`)
      .send({ refreshInterval: 'weekly' });
    expect(on.body.data.refreshInterval).toBe('weekly');

    const off = await as(token)
      .patch(`/v1/tenant/data-sources/${dataSourceId}/refresh`)
      .send({ refreshInterval: null });
    expect(off.body.data.refreshInterval).toBeNull();
    expect(off.body.data.nextRefreshAt).toBeNull();
  });

  it('queues the sources whose refresh is due', async () => {
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>Content.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, {
      url: `${origin}/docs`,
      depth: 0,
      refreshInterval: 'daily',
    });

    // Backdate it, as a day passing would.
    await runAsSystem('backdate', () =>
      prisma.dataSource.update({
        where: { id: dataSourceId },
        data: { nextRefreshAt: new Date(Date.now() - 60_000) },
      }),
    );

    const result = await runCrawlRefresh({});
    expect(result.queued).toBeGreaterThanOrEqual(1);

    const source = await readSource(dataSourceId);
    // Rescheduled before it is queued, so a site slower than its own interval
    // cannot queue itself repeatedly.
    expect(source.nextRefreshAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('computes the next time from the interval', () => {
    const from = new Date('2026-08-28T10:00:00Z');
    expect(nextRefreshFrom('daily', from).toISOString()).toBe('2026-08-29T10:00:00.000Z');
    expect(nextRefreshFrom('weekly', from).toISOString()).toBe('2026-09-04T10:00:00.000Z');
    expect(nextRefreshFrom(null, from)).toBeNull();
  });
});

describe('one workspace cannot reach another’s crawls', () => {
  it('refuses adding the same address twice', async () => {
    site.routes.set('/docs', [200, 'text/html', page('Docs', '<p>Content.</p>')]);

    const token = await login(owner.email);
    await crawl(token, { url: `${origin}/docs`, depth: 0 });

    const again = await as(token)
      .post('/v1/tenant/websites')
      .send({ agentId: agent.id, url: `${origin}/docs`, depth: 0 });

    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/already a source/i);
  });

  it('refuses a URL the guard blocks', async () => {
    const token = await login(owner.email);
    const res = await as(token)
      .post('/v1/tenant/websites')
      .send({ agentId: agent.id, url: 'file:///etc/passwd', depth: 0 });

    expect(res.status).toBe(422);
  });

  it('will not re-crawl a source belonging to somebody else', async () => {
    const token = await login(owner.email);
    const res = await as(token).post('/v1/tenant/data-sources/00000000-0000-4000-8000-000000000000/recrawl');

    expect(res.status).toBe(404);
  });
});

// =============================================================================
//  A whole website, understood (2026-12-10)
// =============================================================================

describe('reading a whole website', () => {
  it('finds pages from the sitemap that nothing links to', async () => {
    site.routes.set('/', [200, 'text/html', page('Home', '<h1>Acme</h1><p>Welcome to Acme widgets.</p>')]);
    site.routes.set('/sitemap.xml', [
      200,
      'application/xml',
      `<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url><url><loc>${origin}/hidden-offer</loc></url></urlset>`,
    ]);
    site.routes.set('/hidden-offer', [200, 'text/html', page('Secret offer', '<p>Half price on Tuesdays.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId, outcome } = await crawl(token, { url: `${origin}/`, depth: 1 });
    expect(outcome.outcome).toBe('succeeded');
    expect(site.hits).toContain('/hidden-offer');

    const chunks = await readChunks(dataSourceId);
    expect(chunks.map((chunk) => chunk.content).join('\n')).toContain('Half price on Tuesdays.');
  });

  it('keeps each page’s route, structure and HTML source, and a site map of every page', async () => {
    site.routes.set('/', [
      200,
      'text/html',
      `<!doctype html><html><head><title>Acme</title><meta name="description" content="Widgets for everyone"></head>
       <body><nav><a href="/pricing">Pricing</a></nav>
       <main><section class="hero">
         <h1>Build faster</h1>
         <button>Start free</button>
       </section></main><script>secret()</script></body></html>`,
    ]);
    site.routes.set('/pricing', [200, 'text/html', page('Pricing', '<p>Starter costs 999.</p>')]);

    const token = await login(owner.email);
    const { dataSourceId } = await crawl(token, { url: `${origin}/`, depth: 1 });
    const chunks = await readChunks(dataSourceId);
    const all = chunks.map((chunk) => chunk.content).join('\n');

    // The home page says it is the landing page, and gives its route and description.
    expect(all).toMatch(/This is the home page — the landing page/);
    expect(all).toContain('Page description: Widgets for everyone');
    // Its structure: links (routes) and buttons.
    expect(all).toContain(`Link: Pricing → ${origin}/pricing`);
    expect(all).toContain('Buttons: Start free');
    // Its source, as its own code passage, indentation kept and scripts removed.
    const code = chunks.filter((chunk) => chunk.metadata?.kind === 'code');
    expect(code.length).toBeGreaterThan(0);
    expect(code[0].content).toContain('```html');
    expect(code[0].content).toContain('<section class="hero">\n         <h1>Build faster</h1>');
    expect(code[0].content).not.toContain('secret()');
    expect(code[0].metadata.url).toBe(`${origin}/`);
    // A site map lists every route.
    expect(all).toMatch(/Site map of 127\.0\.0\.1/);
    expect(all).toMatch(/\/pricing — Pricing/);
  });

  it('hands a "landing page code" question the home page’s HTML', async () => {
    site.routes.set('/', [200, 'text/html', page('Acme', '<section class="hero"><h1>Build faster</h1></section>')]);
    const token = await login(owner.email);
    await crawl(token, { url: `${origin}/`, depth: 0 });

    const { codePassagesFor } = await import('../../src/services/retrieval.service.js');
    const code = await runAsSystem('code passages', () =>
      codePassagesFor({ tenantId: tenant.id, agentId: agent.id, question: 'landing page ka code do', passages: [] }),
    );
    expect(code.length).toBeGreaterThan(0);
    expect(code[0].content).toContain('<section class="hero">');
    expect(code[0].source.url).toBe(`${origin}/`);

    const none = await runAsSystem('no code', () =>
      codePassagesFor({ tenantId: tenant.id, agentId: agent.id, question: 'What are your prices?', passages: [] }),
    );
    expect(none).toEqual([]);
  });
});
