# Phase 16 — AI Training Studio: Webpage & HTML Ingestion

**Goal:** a customer can point at their own documentation and have the agent
read it — safely, politely, and again when the site changes.
**Status:** complete. All 8 modules.
**Date:** 2026-08-28

Reference: `docs/training-formats.md`.

---

## What was built

A crawler behind a real SSRF guard, a `robots.txt` implementation, HTML content
extraction, scheduled re-crawling, and a paste-the-markup escape hatch. Every
data source type now has a way in.

### One data source, many pages

A customer adds "docs.acme.com, two levels deep" as **one** thing. They re-crawl
it as one and delete it as one — so it is one `DataSource` whose parsed document
holds every page, each block carrying the URL it came from.

The alternative, a row per page, puts forty rows in their list for something
they added once, and turns re-crawling into a reconciliation problem (which
pages vanished? which are new?) instead of a replacement.

Each page becomes a level-1 heading, so a passage's section path names the page
it came from and a citation can say _which_ page said it.

### The SSRF guard is the substance of this phase

A webhook POSTs a payload and ignores the response. A crawler **fetches a page,
follows the links inside it, and shows the customer what it found** — so an SSRF
here is not a blind request, it is a read primitive with a UI attached. The
classic target is `169.254.169.254`, the cloud metadata service, which hands
credentials to anything that asks from inside the network.

Phase 11's hostname-string check is not enough for that, and three things follow
that a regex cannot cover:

1. **The name is not the address.** `evil.example.com` can have an A record
   pointing at `127.0.0.1`, so DNS is resolved and _every_ answer must be
   public — not merely the first, or a name with both records passes and then
   connects to whichever the resolver returns.
2. **Redirects are a second chance.** A public URL that 302s to the metadata
   service passes any check done only on the first URL, so redirects are
   followed by hand and each hop re-validated.
3. **Links found in a page are attacker-controlled**, and go through the same
   gate as the URL the customer typed.

What is _not_ covered is said out loud rather than papered over: a DNS rebind
between the check and the connection. Closing it needs the socket pinned to the
validated address, which Node's `fetch` does not expose.

### robots.txt, and why it is not optional

The crawler runs from our servers on our IP addresses. If it hammers a site or
walks into an area the owner marked off, the complaint arrives at us — and one
customer pointing it at a competitor can get _our_ address blocked for
everybody.

The rules implemented are the ones sites actually use: `User-agent` groups with
a named group beating `*`, `Allow`/`Disallow` with **longest match winning**,
`Crawl-delay` capped at ten seconds, and `*`/`$` wildcards in paths.

Two readings worth stating:

- **Longest match, not first match.** The 1994 draft says first-match; nobody
  has behaved that way for twenty years, and `Disallow: /docs` with
  `Allow: /docs/public` has to permit the subtree the site explicitly opened.
- **A 5xx on `robots.txt` means the whole site is off-limits.** That is the
  standard's reading and the right one: a site that is struggling is the last
  one to start crawling.

It is fetched once per origin per crawl. Re-reading it for each of forty pages
is forty requests to say the same thing, which is itself the rudeness the file
exists to prevent.

### Finding the article inside the page

A documentation page is perhaps 15% article and 85% navigation, sidebar, cookie
banner and footer. Ingesting all of it is worse than useless: the same
navigation appears on every one of forty crawled pages, so the index fills with
forty near-identical passages that compete with real content for every
retrieval, and a question about pricing returns the header menu.

Two passes: strip what is never content (`script`, `nav`, `header`, `footer`,
`aside`, `form`, `role="navigation"`), then prefer a container the page itself
nominates (`<main>`, `role="main"`, `<article>`) over `<body>`.

Deliberately not a readability-score implementation. Scoring every node by
text-to-link ratio is what a general-purpose article extractor needs for
arbitrary news sites; the pages a customer crawls are their own documentation,
and those overwhelmingly use the semantic elements.

### Four independent limits

Any one of them alone has an obvious way round, so: same host by default; a
depth limit, so a link cycle cannot walk the internet; a page cap, so a calendar
widget generating infinite URLs stops rather than filling the disk; and a delay
between requests, raised when a site's `Crawl-delay` asks for more.

### Pasted HTML is the escape hatch, and it is needed

The crawler runs no JavaScript and holds no credentials, so a page behind a
login and a page that renders client-side are both unreachable. Offering only
the crawler leaves those customers with no route at all. `HTML_SNIPPET` is text
on the row rather than a stored file — it is markup somebody pasted into a form,
and it has no other home.

### Re-crawling is replacement, not reconciliation

A website changes; an uploaded PDF does not, which makes this the only source
that re-reads itself. `daily` or `weekly`, swept **hourly** — checking once a
day would make a "daily" refresh drift by up to 24 hours depending on when it
was set up.

---

## Bugs found and fixed while building

**Scanning failed every crawl.** The `SCANNING` stage reads the stored file, and
a website has none — every crawl died on "This file has no stored content"
before parsing began. Crawled markup is never stored as a file and never handed
back to anybody, so the scanner is skipped for sources with no stored content,
which is also the honest reason rather than a special case.

**The page-limit warning could never fire.** It checked `queue.length > 0` after
the loop — but the queue _stops growing_ at the budget, so by the end it is
always empty. A customer whose 200-page site produced 50 pages was told nothing
about why. Links withheld by the budget are now counted.

**The refresh sweep skipped every completed crawl.** It excluded sources whose
status was `SCANNING`/`PARSING`/`CHUNKING`/`EMBEDDING`, meaning "don't re-queue
something already working" — but `EMBEDDING` is where the pipeline currently
_rests_, so every finished crawl was excluded forever. The test is now a live
job, which does not move as phases land.

**`::ffff:127.0.0.1` passed the guard.** Node's URL parser rewrites it as
`::ffff:7f00:1`, so a regex looking for a dotted quad inside a v6 address sees
nothing. IPv6 is now expanded to eight 16-bit groups and the v4-mapped range
read from the last two — which catches every spelling.

**Table rows ran together in HTML**, the same `<tr>`-as-a-boundary bug fixed in
the DOCX parser in Phase 14. A pricing table became one passage reading
`Plan | Price | Starter | 999`. Worth noting that it recurred in a second
parser written the same way.

---

## Decisions worth remembering

| Decision                                            | Why                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| One `DataSource` per crawl, not per page            | It is one thing to the customer; a row per page makes re-crawl a merge   |
| Each page is a level-1 heading                      | The section path then names the page a citation came from                |
| DNS resolved and every answer checked               | A public name can have a private A record                                |
| Redirects followed by hand, each hop re-validated   | A 302 to the metadata service defeats a check on the first URL only      |
| Discovered links go through the same gate           | Links in a page are attacker-controlled                                  |
| IPv6 expanded to groups rather than matched as text | The URL parser rewrites `::ffff:127.0.0.1` and a regex sees nothing      |
| `robots.txt` 5xx means the whole site is off-limits | A struggling site is the last one to crawl                               |
| Longest-match `Allow`/`Disallow`                    | First-match blocks the subtree a site explicitly opened                  |
| `robots.txt` cached per origin                      | Re-reading it per page is the rudeness the file prevents                 |
| Strip chrome, then prefer `<main>`                  | Forty copies of a nav menu outrank the content they surround             |
| No readability scoring                              | Customers crawl their own docs, which use the semantic elements          |
| JavaScript not run, and said so                     | "No text found" otherwise sends somebody hunting a bug in a fine page    |
| Same host by default                                | Following a link off-domain crawls a stranger, from our IP               |
| Scanning skipped when there is no stored file       | Nothing is stored and nothing is handed back; there are no bytes to scan |
| Re-crawl replaces, never merges                     | Pages that vanished should stop being answered from                      |
| Refresh swept hourly                                | A daily check makes "daily" drift by up to a day                         |
| Depth offered as three choices, not a number        | A numeric field invites 5, which is thousands of someone else's pages    |

---

## Tests

- `backend/tests/unit/crawler.test.js` — 36 tests. The SSRF guard (schemes,
  private ranges, the metadata address, v4-in-v6, credentials, DNS answers
  including a mixed public/private one), `robots.txt` (group precedence,
  longest match, empty `Disallow`, wildcards, delay capping), HTML extraction
  (chrome removal, `<main>` preference, headings, tables, `<pre>`, entities,
  malformed markup, the JavaScript-only page) and link discovery.
- `backend/tests/integration/crawl-pipeline.test.js` — 26 tests, against a real
  `http.Server` rather than a mocked `fetch`: redirects, content types, status
  codes and robots.txt being fetched at all are exactly what a mock would define
  away. Covers depth, the page cap, host confinement, de-duplication, a broken
  link mid-crawl, robots refusal at both the door and mid-crawl, pasted HTML,
  re-crawl replacing passages, and the refresh sweep.

The fixture server is on loopback, which the guard blocks — correctly. A narrow
test seam (`__allowLoopbackForTests`) permits `127.0.0.1` and nothing else, and
throws outside the test environment. The guard's own unit tests never enable it,
so the real classification stays under test.

**Backend: 697 tests passing** (25 files). Frontend: 36 passing, builds clean.
Both lint clean.

---

## Follow-ups

- **No sitemap support.** `Sitemap:` lines are parsed and collected but unused.
  Following one would find pages that are not linked from anywhere, which is
  common in documentation.
- **DNS rebinding**, as described above.
- **No per-tenant crawl rate limit.** One workspace can start several crawls at
  once, and the politeness delay is per crawl rather than per host across the
  fleet.
- **Redirect chains are not deduplicated across pages.** Two links that both
  redirect to the same destination fetch it twice.
- **`Crawl-delay` blocks the worker.** A site asking for ten seconds occupies an
  ingestion worker doing nothing for most of the crawl. It should yield.
- **No incremental re-crawl.** A refresh re-fetches every page, ignoring
  `Last-Modified` and `ETag`, which is wasteful for a large site that changed
  one page.
