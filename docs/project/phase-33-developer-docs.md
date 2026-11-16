# Phase 33: Developer docs in every language

The docs portal covered Node, Python, PHP and curl, and only in the hand-written guides. Endpoints
showed a type outline instead of an example. This phase adds Java, Go, C# and Ruby everywhere, a
request and an example response for every endpoint, and webhook verification in each language.

## What shipped

| Module                      | Where (frontend repo)                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 33.01 Samples per endpoint  | `src/lib/code-samples.js`, shown in `EndpointReference.jsx` under **Request**                                      |
| 33.02 Example responses     | Same file (`exampleOf`, `responseExamples`). Every declared status gets an example; errors use the frozen envelope |
| 33.03 Guides in 8 languages | `src/config/docs-samples-http.js`, merged in `docs-samples.js` in one order                                        |
| 33.04 Webhook verification  | `WEBHOOK_VERIFY` on `/docs/webhooks`                                                                               |
| 33.05 One language choice   | `CodeTabs` keeps a shared choice: one click switches every sample on the page and is remembered                    |
| 33.06 Tests                 | `tests/code-samples.test.js`, `tests/docs-portal.test.jsx` (frontend); a new `/v1/chat/stream` test (backend)      |

The languages are curl, Node.js, Python, PHP, Java, Go, C# and Ruby. The SDK languages use the
SDKs in the guides. Everything else, and every per-endpoint sample, uses plain HTTP from the
standard library. That works for every endpoint and shows what goes over the wire.

## How the samples were checked

Each sample was generated for every operation in the real `/v1/openapi.json` (12 operations ×
8 languages = 96 files) and run through that language's own toolchain:

| Language | Check                               | Result |
| -------- | ----------------------------------- | ------ |
| Python   | `py_compile`                        | 12/12  |
| Node.js  | `node --check`                      | 12/12  |
| Java     | `javac` (JDK 17)                    | 12/12  |
| curl     | `bash -n`                           | 12/12  |
| PHP      | `php -l` (PHP 8.3, Docker)          | 12/12  |
| Ruby     | `ruby -c` (Ruby 3.3, Docker)        | 12/12  |
| Go       | `go vet` (Go 1.23, Docker)          | 12/12  |
| C#       | `dotnet build` (.NET 8 SDK, Docker) | 12/12  |

All 96 compile. The webhook verifiers in all seven programming languages were also **executed**
against real signatures in six cases: valid, wrong signature, wrong length, stale timestamp, empty
header and a garbage header. Each returned the right answer in every case (42/42) and none threw.

## Found along the way

- **Streaming was documented wrong everywhere.** The server sends `delta` events. The three SDK
  READMEs, their doc comments, the OpenAPI description and the portal all said `token`. The SDK
  tests used invented `token` fixtures, and no test read the public `/v1/chat/stream` endpoint,
  so nothing failed. A developer who copied the sample printed nothing at all. The docs now match
  the server, since the server is the frozen contract. The fixtures say `delta`, and a backend test
  pins the event names and their order.
- **The Node.js webhook sample could be made to throw.** `timingSafeEqual` throws on inputs of
  different lengths, so a request with a short `v1` turned into a 500 instead of a refused
  signature. Every version now checks the length first or uses a comparison that handles it.
- **The PHP SDK's `composer.json` was not valid JSON** (`"AgentSaas\Tests\\"`, an invalid `\T`
  escape) and had been that way since Phase 26. `composer install` failed on it, and Packagist
  would have refused the package. It is fixed and `composer validate` passes. Its 22 tests run
  green for the first time on record (PHP 8.3, Docker).
- Node 22+ has its own experimental `localStorage`, which hides jsdom's in tests.
  `tests/setup.js` provides an in-memory one.
- The pre-existing lint error in `sdks/node/src/index.js` (`no-promise-executor-return`) is fixed.

## Not done

- The hand-written guide snippets are fragments (they reuse a `client` from the quickstart), so
  only the per-endpoint samples and the webhook verifiers were compiled.
- The compile checks ran by hand. A CI job that runs them on every change would keep it that way
  (candidate for Phase 37).
