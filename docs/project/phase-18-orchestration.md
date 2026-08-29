# Phase 18 — Answering a question

Phase 17 made the knowledge base searchable. This phase turns a search result into an answer:
what the agent says, what it refuses to say, and what it can point at as evidence.

## The graph

```
            ┌──────────────────────────────────────────────────────┐
question ──▶│ 0. guardrail (question)  restricted topic? ──▶ fallback
            │ 1. rewrite               follow-up? resolve it
            │ 2. retrieve              hybrid or vector, per plan
            │ 3. decide                any passages? ──────▶ fallback
            │ 4. generate              model chain, one budget
            │ 5. refusal               NO_ANSWER? ─────────▶ fallback
            │ 6. guardrail (answer)    restricted topic? ──▶ fallback
            │ 7. cite                  parse [n] markers
            └──────────────────────────────────────────────────────┘
```

Five of the eight steps exist to **not** answer. That is the shape of the product: an agent that
invents a confident answer with a citation is worse than one that says it does not know, because a
wrong answer nobody can distinguish from a right one is one somebody acts on.

Every step appends to `trace`, and the trace is returned with the answer. That is not debugging
scaffolding — it is what the playground shows, and it is what makes "why did it say that?" a
question with an answer.

### Why not LangChain / LangGraph

The spec names them. They were not used, deliberately:

- Three services already speak the same OpenAI-compatible client pattern (embeddings, vision,
  speech). A fourth shape would be the odd one out.
- Retrieval was built, tuned and measured against the live provider in Phase 17. Wrapping it in a
  `Retriever` adapter adds a layer whose only job is to satisfy an interface.
- The graph is one branch and eight steps of explicit code. A framework would hide the one thing
  this phase is for: seeing exactly what happened.

Every module's **outcome** is delivered. The one deferred piece is 18.02's "connected DB" branch —
that belongs to Phase 24, where database connectors exist to route to.

## Decisions worth remembering

**No passages means no model call.** Retrieval returning nothing below the score threshold ends the
run at step 3. Asking a model to answer from an empty context costs money and invites exactly the
invention the threshold exists to prevent.

**The model is given a way to refuse.** `NO_ANSWER` is a single token, so matching it is
unambiguous. It is matched *anchored* to the start (`/^[*_`\s]*no[_\s]?answer\b/i`), because a model
sometimes bolds it or follows it with an explanation — and because an answer that merely *discusses*
the token must not be mistaken for a refusal.

**The model's citations are a claim, not the record.** `[n]` markers are parsed and validated
against the passage list; a `[7]` when two passages were retrieved is dropped. A fabricated citation
is worse than none, because it is what makes a wrong answer believable. When a model cites nothing
at all, every retrieved passage is attributed with `inferred: true` — honest, and better than an
answer with no visible grounds.

**Grounding rules go last in the system prompt.** The customer writes the persona and can write
anything in it. The last instruction a model reads is the one it follows, so the rules that make the
product trustworthy are appended after the persona rather than before it.

**Restricted topics are checked twice, and the question is checked first.** The prompt is advice a
determined question can talk a model out of; the post-hoc check cannot stop tokens being spent but
can stop the output reaching anybody. Checking the *question* up front means a question that will be
blocked whatever comes back costs neither a retrieval nor a generation — and the block is certain
rather than dependent on how the model phrased its refusal. A refusal is also itself a leak: "I
can't discuss competitor pricing" confirms the topic exists.

**Single words match on word boundaries, phrases match as written.** A restricted topic of `arm`
must not block `warm`. A `TOO_COMMON` stop set drops topics like `the` that would block everything.

**A follow-up is rewritten for retrieval only.** "And what about those?" retrieves nothing — the
passages that answer it do not contain "those". The rewrite resolves the reference from the
conversation and is used *only* as the search query; the model still answers the question the person
actually asked. A failed or absurd rewrite falls back to the original question, because losing the
rewrite should cost retrieval quality, not the answer.

**Memory is a window, not a summary.** Six turns, replayed verbatim. A running summary is a model's
paraphrase, and once it is in the context the agent can quote it as though it were sourced — which
is precisely the failure this product exists to avoid.

**Citations are stored on the message.** Re-ingesting a document changes its passages, so a citation
resolved months later would point at whatever the document says *then*. An answer must be traceable
to what it was actually grounded in.

**One budget for the whole answer, one timeout per model.** Four models at 60s each is four minutes
of somebody watching a spinner. `LLM_REQUEST_BUDGET_MS` (45s) is what the customer's user will
actually wait; `LLM_TIMEOUT_MS` (60s) is the per-model ceiling.

**`tried` includes the model that answered.** It is what the trace shows, and a list that omitted
the winner read as "we asked nobody" on the common path.

**A provider outage shows the customer's fallback, not an error.** Their end user asked a question
and deserves a sentence. "Our AI provider is down" is our problem to see in the logs.

## The model chain, as of 2026-08-28

Four of the five models configured before this phase were dead. Every candidate was probed against
the live provider before any code was written:

| Model | Verdict |
| --- | --- |
| `nvidia/nemotron-3-super-120b-a12b` | **LLM_1** — strongest, used by `priority_model` plans |
| `nvidia/nemotron-3-nano-30b-a3b` | **LLM_2** — the default start of the chain |
| `openai/gpt-oss-120b` | **LLM_3** |
| `moonshotai/kimi-k3` | **LLM_4** |
| `deepseek-ai/deepseek-v4-flash` | 410 Gone, EOL 2026-08-07 |
| `mistralai/mistral-small-4-119b-2603` | 410 Gone, EOL 2026-07-27 |
| `mistralai/mistral-medium-3.5-128b` | 410 Gone, EOL 2026-08-07 |
| `moonshotai/kimi-k3-free` (TokenRouter) | 503, no available channel |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | leaks `"Here's a thinking process:"` into `content` |
| `deepseek-v4-flash-0731`, `google/gemma-4-31b-it` | over 45s |

A `410` retires a model for the life of the process — re-trying an EOL'd model would add its full
timeout to every answer forever. `stripThinking` handles the leak shapes anyway, because a model can
start doing it after a provider-side update.

`priority_model` (plan feature, Phase 18) decides where in the chain a tenant starts: index 0 for
priority plans, index 1 for everyone else. Not a degraded answer — the second model is a real model.
A start index past the end of the chain falls back to the whole chain rather than to nothing.

## What was built

| File | What it is |
| --- | --- |
| `src/lib/llm.js` | Chat client: chain walk, failover, retirement, per-model timeout, `stripThinking` |
| `src/config/prompts.js` | System prompt, numbered CONTEXT, rewrite prompt, `NO_ANSWER` |
| `src/services/guardrails.service.js` | Restricted-topic matching, question and answer |
| `src/services/agent-graph.service.js` | The graph, citation parsing, prompt-config defaults |
| `src/services/conversation.service.js` | Conversations, the memory window, transcripts |
| `POST /v1/tenant/ask` | Ask an agent; `persist: false` for a dry run |
| `GET /v1/tenant/ask/status` | Whether this deployment can answer, and with which models |
| `GET /v1/tenant/conversations` `…/:id` | List and transcript |

## Tests

- `tests/unit/llm.test.js` — 16. The **real** `complete()` against a stubbed `fetch`: failover on
  500, on an empty 200 body, on a connection error; permanent retirement on 410; the per-model
  timeout; plan-based chain start; every `stripThinking` shape.
- `tests/integration/orchestration.test.js` — 50. Real Postgres, real pgvector, real retrieval, real
  routes; the chat model is scripted so a refusal, an outage and a bad citation marker can be
  produced on demand. Covers every branch of the table above, conversation persistence and memory
  replay, tenant isolation of both answers and transcripts, the API surface, and latency.

Both suites are offline and free to run. No test in this repository calls a live third party.

## Not done here

- The playground UI is Phase 20.
- The prompt-configuration editor is Phase 19; until then `loadPromptConfig` returns a working
  default, because an agent that cannot answer until somebody writes a persona looks broken on day
  one.
- Streaming responses. The channels that need them arrive in Phase 20+, and the shape of `ask()`
  admits a streaming variant without changing the graph.
- Per-answer usage metering. Phase 22.
