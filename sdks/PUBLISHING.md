# Publishing the SDKs

**Nothing here has been published.** Module 26.08 is deliberately not done, and
this document is what is needed to do it.

Publishing to npm, PyPI and Packagist is irreversible in the way that matters:
a version number, once taken, can never be reused, and a name, once claimed by
somebody else, is gone. It also requires accounts and tokens that belong to the
business, not to a build. So it is a decision to be made deliberately, with the
real package names and the real API URL settled first.

---

## Before anything is published

### 1. The package names are placeholders

| SDK | Placeholder | Decide |
| --- | --- | --- |
| Node | `nexatechinnovationagent` | The npm **org** must exist and be owned by you. |
| Python | `nexatechinnovationagent` | PyPI names are global and first-come. Check availability. |
| PHP | `nexatechinnovationagent/sdk` | The Packagist vendor must match your GitHub org. |

Check each one before claiming any of them — a set of names that do not match
across the three registries is a permanent inconsistency in every piece of
documentation.

```bash
npm view nexatechinnovationagent         # should 404
pip index versions nexatechinnovationagent    # should find nothing
curl -s https://packagist.org/packages/nexatechinnovationagent/sdk.json | head
```

### 2. The default base URL is a placeholder

Every SDK falls back to `https://api.example.com/v1`. That must be the real
production API host before publishing, or every customer who omits `baseUrl`
sends their key to a domain you do not own.

- `sdks/node/src/index.js` → `DEFAULT_BASE_URL`
- `sdks/python/nexatechinnovationagent/client.py` → `DEFAULT_BASE_URL`
- `sdks/php/src/AgentClient.php` → `DEFAULT_BASE_URL`

The same placeholder appears in the three READMEs.

### 3. All three test suites pass

Verified 2026-12-07 (the PHP suite in the `composer:2` Docker image, PHP 8.5):

```bash
cd sdks/node   && npm test                              # 21 passing
cd sdks/python && python -m unittest discover -s tests  # 20 passing
cd sdks/php    && composer install && composer test     # 22 passing
```

### 4. Test keys answer in test mode

Since 2026-12-07 a `sk_test_` key gets a fixed "I am working" reply from
`/v1/chat` and `/v1/chat/stream` (`testMode: true`): no model call, no usage,
no transcript. The answer has the live shape, so code moves from test to live
by changing the key only. Mention it in each README's quick start.

---

## Release process

Each SDK's major version tracks the API's. `1.x` is `v1` — see
[`docs/api-versioning.md`](../docs/api-versioning.md).

Within `1.x`:

- **patch** — a fix with no change to the signature of anything;
- **minor** — a new method, or support for a new optional API field;
- **major** — only alongside a new API version.

The version appears in three places per SDK and they must agree: the package
manifest, the `User-Agent` constant, and the changelog.

### Node

```bash
cd sdks/node
npm test
npm version <patch|minor|major>       # also updates VERSION in src/index.js — check it
npm publish --access public
```

`--access public` is required for a scoped package; without it npm refuses, or
worse, publishes privately and the install instructions silently stop working.

### Python

```bash
cd sdks/python
python -m unittest discover -s tests
python -m build
python -m twine check dist/*
python -m twine upload dist/*
```

`twine check` before `upload`, always: a malformed README renders as raw text on
the PyPI page and cannot be fixed without a new version number.

### PHP

Packagist publishes from a git tag; there is no upload step.

```bash
cd sdks/php
composer test
git tag sdk-php/v1.0.0
git push origin sdk-php/v1.0.0
```

The package must first be submitted once at
[packagist.org/packages/submit](https://packagist.org/packages/submit) and the
GitHub webhook enabled, or tags are never noticed.

---

## Credentials

None of these belong in this repository, in `.env`, or in a build script that
runs on a developer's machine.

| Registry | Secret | Where |
| --- | --- | --- |
| npm | automation token | CI secret `NPM_TOKEN` |
| PyPI | API token, project-scoped | CI secret `PYPI_TOKEN` |
| Packagist | GitHub webhook | repository setting |

Use **project-scoped** tokens, not account-wide ones. An account-wide npm token
that leaks can publish to every package the account owns; a project-scoped one
can only damage the package it was made for.

---

## After the first publish

1. Install each package from its registry into an empty project and run the
   quickstart from its README. A package that publishes and does not install is
   a common and embarrassing failure — usually a missing file in `files` or
   `packages.find`.
2. Point the dashboard's snippets at the real names — they are already correct
   in `frontend/src/pages/tenant/ApiKeysPage.jsx`, but check them against what
   was actually published.
3. Publish the docs portal (Phase 27) with the same names.

---

## Why this is not automated here

A CI workflow that publishes on a tag is the right end state, and writing one is
half an hour. It is not written yet because it would need the tokens above to
exist first, and a publishing workflow that is committed before anybody has
decided the package names is a workflow that will publish the wrong thing the
first time somebody pushes a tag by accident.

Settle the names, create the tokens, then add the workflow.
