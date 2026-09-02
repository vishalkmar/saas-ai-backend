# Phase 19 — The persona

Phase 18 made the agent answer. This phase gives the customer control over *how* it answers, and
over what it will not say — safely enough that they can experiment without breaking a live agent.

## The shape

```
  live version ──────────────────────────────┐
        ▲                                    │  seeds
        │ agent.livePromptConfigId           ▼
   ┌────┴─────┐   publish    ┌─────────┐  edit  ┌───────┐
   │  v1 v2 v3 │◀────────────│  draft  │◀───────│ form  │
   └────┬─────┘   (copy +    │ (v0)    │        └───┬───┘
        │          delete)   └─────────┘            │ preview
        │ rollback                                  ▼
        └──────── pointer moves ──────▶      real documents,
                  (nothing rewritten)        real graph, nothing saved
```

**Versions are immutable. One pointer says which is live.** Editing produces a draft; publishing
copies it to the next numbered version and moves the pointer; rolling back moves the pointer to a
version that already exists.

That is the same shape as `agent.embeddingVersion` from Phase 17, for the same reason: changing what
is live becomes one atomic update instead of a sequence that can be interrupted halfway. A tenant is
never briefly running no persona, or two.

## Decisions worth remembering

**Phase 18 was changed to follow the pointer.** `loadPromptConfig` previously read "the newest
published version". After a rollback that is the version the customer just rolled *away from* — so
the UI would show v1 as live, the history would look right, and the agent would keep answering as
v2. The integration test for this asserts on the words the agent produces, not on the pointer,
because that is the only way to catch it.

**Version 0 is the draft.** `@@unique([agentId, version])` then enforces "at most one draft per
agent" in the database rather than in a service that could be raced. Two editors in one workspace
edit the same draft and see each other's work; a second draft would silently fork the persona and
one of them would lose everything at publish.

**A new draft starts from what is live, not from the platform default.** The customer is editing the
persona their agent is using right now. Changing one field must not quietly revert the other nine to
defaults they never chose.

**Validation runs on the merged document, not on the patch.** The editor sends single fields as
somebody types, so a patch of `{ personaName }` has no prompt in it. Checking the patch alone
rejected every partial save with "a persona needs a prompt" — wrong, and impossible to work around.

**Publishing is attributed to whoever published, not whoever started the draft.** The draft's
content is copied into a new row rather than the draft being renumbered in place, because publishing
is the act that changes what customers hear and it is the one the audit trail has to get right.

**Three things are refused at save; everything softer is a hint.** A configuration is blocked only
when it would break the agent in a way the customer experiences as "it stopped answering":

| Refused | Why |
| --- | --- |
| A restricted topic in the `TOO_COMMON` set (`the`, `price`, …) | It appears in almost every answer, so nearly every question would be refused |
| A topic shorter than three characters | A fragment, not a topic |
| A topic that appears in the persona itself | The agent is told to discuss it and forbidden from doing so — self-defeating, and silent |

Everything else — a prompt that is too short, a fallback that points nowhere, a tone written as an
essay, a temperature above 0.6 — comes back as a hint the customer can ignore. They know their
business; `prompt-guidance.js` does not.

**The problems are per-field, in `details`.** One banner covering everything wrong with a form is a
banner people stop reading. The editor puts each problem next to the input it belongs to.

**Preview runs the real graph.** Real retrieval over the customer's real documents, real guardrails,
real citations, with the draft in place of the live config and nothing persisted. A preview that
took a different code path would be a demo, and the first thing a customer would discover after
publishing is that it had lied to them. `answerQuestion` gained a `config` override for exactly
this — one parameter rather than a parallel implementation.

**Preview sends what is on screen, not what was saved.** So does Publish: when the form is dirty it
saves first, then publishes. Publishing a draft that is one edit behind what the customer is looking
at is the kind of surprise nobody forgives.

**Reading is open to every member; changing is Owner-only.** The persona is what the customer's own
customers hear, and a restricted topic is often there because saying it is a legal or commercial
problem. That is closer to branding than to the training work an Editor does daily. Preview stays
open to Editors — it changes nothing and costs one model call.

**The writing guidance lives in the backend.** Every rule in it describes something the platform
actually does — the grounding rules appended after the persona, the two-way restricted-topic check,
the fallback. Written into a React component it would drift the first time one of those changed, and
the customer would be reading advice about a product that no longer works that way.

## What was built

| File | What it is |
| --- | --- |
| `src/services/prompt-config.service.js` | Drafts, versions, publish, rollback, preview, save-time validation |
| `src/config/prompt-guidance.js` | The in-product guidance and the per-draft hints |
| `src/schemas/prompt.schemas.js` | Request shapes; every field optional so the editor can PATCH one |
| `GET /v1/tenant/agents/:id/prompt` | Live, draft, history and guidance in one request |
| `PUT`/`DELETE …/prompt/draft` | Save or discard the single draft |
| `POST …/prompt/publish` | Publish the draft as the next version |
| `POST …/prompt/versions/:v/rollback` | Move the pointer |
| `POST …/prompt/preview` | Try a configuration; `run: false` renders the prompt for free |
| `GET /v1/tenant/prompt/guidance` | The writing guidance |
| `frontend/.../PersonaStudio.jsx` | The editor, preview, history and guidance |
| `frontend/src/lib/api/persona.js` | One query for the whole editor; mutations invalidate it |

## Tests

- `tests/integration/prompt-config.test.js` — 43. Real Postgres, pgvector and routes; the chat model
  scripted. Drafts, numbering, attribution, audit entries, all four rollback failure modes, save-time
  validation, guardrail enforcement on the answering path, preview (including that it persists
  nothing), permissions and tenant isolation.
- `frontend/tests/persona-studio.test.jsx` — 18. The parts of the screen that can lose work or
  mislead: the form opening pre-filled, Publish sending what is on screen, preview using the unsaved
  form, "Live" following the pointer rather than the highest version.

Backend 830 passing, frontend 54.

## One thing fixed on the way through

`revenue.test.js` asserted that the platform-wide revenue-churn percentage exceeded the
customer-churn percentage. Both are global figures every tenant in the database contributes to, so
the test passed or failed on what other suites had left behind — and it began failing once this
phase added another fixture set. It now asserts on its own scenario's deltas (1 of 3 customers, 98%
of their revenue), which is what the module was always about.

## Not done here

- Agent CRUD. Agents are created with the workspace; a create/rename/delete surface is not part of
  this phase and nothing here needs it.
- A/B testing two personas against each other. Real, but it needs the conversation analytics from
  Phase 29 to judge a winner, and guessing at that now would build the wrong thing.
- Per-language personas. `languages` tells the agent which languages it may answer in; a separate
  persona per language is a different feature and nobody has asked for it.
