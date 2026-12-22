# Phase 46 — Answers worth reading

Asked by the owner on 2026-12-22, from the Playground: answers came as walls of `**` and `###`, spilled
out of the chat card, and "show me all pages with their content" for a crawled website returned one
page and "the root div is empty". Wanted: structured, complete, intelligent answers, and a 500-line
system prompt that every agent starts with.

## What was wrong

| Symptom | Cause |
| --- | --- |
| Raw `**`, `###`, bullets run together | The Playground showed answers as plain text |
| Answer outside the card | The card had a fixed height without `min-h-0` on its body |
| "Only one page", "empty root div" | The site is drawn by JavaScript; the crawler read the empty HTML shell (1 page, 4 passages) |
| Short, partial lists | 6 passages and 1,024 answer tokens for every question, including "all pages" |
| Fallback message for a long question | The request was larger than the provider takes (Groq free tier: about 7,000 tokens) |
| Code/landing-page passages never found on re-embedded agents | Helpers filtered the chunk row's `embedding_version` (stays 1) instead of the vector's |

## What changed

- **Formatted answers** — `frontend/src/components/ChatMarkdown.jsx`: headings, lists, tables, code
  blocks with copy, links; React elements only, never HTML. Playground uses it; the card scrolls inside.
- **JavaScript sites** — `src/lib/page-renderer.js`: a page whose download is an app shell is opened in
  headless Chrome (`BROWSER_PATH`, or a Chrome/Chromium/Edge found on the machine;
  `BROWSER_RENDERING=off` to disable). Every request the page makes passes the crawler's URL guard;
  images, fonts and media are not loaded; WebRTC off; one browser context per site so the site's scripts
  are cached (9 s → 1 s a page); pages are scrolled to load lazy sections; text settling, not network
  idle, ends the wait. Without a browser the crawl works as before and warns. Rendered source is
  stripped of styling attributes and capped at 15,000 characters.
  Result on test.holidaysseychelles.com: 44 pages, 656 passages (was 1 page, 4 passages).
- **Whole-site and one-page questions** — `wantsOverview`, `overviewPassagesFor` (site map + the start of
  each page), `pagePassagesFor` (the home page or a named route, in page order), `answerTokens`
  (4,096 for whole-site, 3,072 for code, at least 2,048 otherwise).
- **Recommended instructions** — `src/config/default-instructions.js`, 505 lines: how to read, join up,
  structure and check an answer; websites, documents, data; formatting; languages; journeys; industries;
  mistakes to avoid; templates; examples. The default for every agent without a published prompt;
  "Use the recommended instructions" on the System Prompt page; `{company}` is the workspace's name.
  Copy for pasting: `docs/recommended-system-prompt.md`. The grounding rules still come last.
- **Fitting the provider** — `fitToBudget` in agent-graph: within `LLM_REQUEST_TOKEN_LIMIT` (default
  7000), the full instructions give way to a 36-line distilled form, the least useful passages are left
  out (and the model is told so, so it never calls content "missing"), then old turns; the answer gets
  the room left. Set the limit to 30000+ on a paid tier and the full instructions are sent.
- **Robustness found on the way** — embedding rate limits (429) are waited out up to a minute instead of
  failing the document; renderer profiles live in a named temp folder and stale ones are removed.

## For the owner

- Groq's free tier allows about 7,000 tokens per request and **1,000 output tokens per minute** on the
  model in use: two long answers in a minute and the third fails. A launch needs a paid tier (Groq Dev
  tier, or another provider); then raise `LLM_REQUEST_TOKEN_LIMIT`.
- The production server needs Chrome or Chromium for JavaScript sites (`BROWSER_PATH`).
- Gemini embeddings on the free tier rate-limit large sites; indexing now waits, so it is slower, not broken.
