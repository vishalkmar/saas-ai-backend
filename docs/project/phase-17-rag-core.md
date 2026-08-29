# Phase 17 — RAG Core: Chunking, Embeddings & Vector Database

**Goal:** a customer's documents become searchable meaning, and a question
returns the passages that answer it — or nothing at all.
**Status:** complete. All 10 modules.
**Date:** 2026-08-28

Reference: `docs/rag-architecture.md`.

---

## The phase began by finding the model was dead

The first thing done here was to call the configured embedding provider. It
answered:

```
410 Gone — The model 'nvidia/nv-embedqa-e5-v5' has reached its
end of life on 2026-08-25T09:00:00Z and is no longer available.
```

Three days earlier. Nothing in the codebase would have noticed until the first
document was ingested, and it would have surfaced as "ingestion is broken".

That is not a footnote to this phase, it is the argument for how the rest of it
is built. An embedding model is not permanent, vectors from two models are not
comparable, and a design that cannot survive a model change is a design that
will need a full outage to fix. Hence versioning, hence the boot-time dimension
check, hence a `410` being classified as permanent-and-worth-showing rather than
retried four times behind a generic error.

Of the models actually enabled on this account, one works:
`nvidia/nemotron-3-embed-1b`, **fixed at 2048 dimensions**, no truncation.

---

## What was built

### The vectors live in pgvector, beside the rows that describe them

Not a separate vector service. The retrieval problem here is _scoped_ search —
one tenant, one agent — and with the vectors in the same database that scope is
a `WHERE` clause rather than a second system holding a copy of which chunks
exist. "The vector store and the database disagree" is a class of bug that does
not arise when there is one store.

### 2048 dimensions forced a real decision

pgvector refuses to index a `vector` column above 2000 dimensions:

```
ERROR: column cannot have more than 2000 dimensions for hnsw index
```

Verified directly rather than assumed, along with the fix: an HNSW index on a
`halfvec` cast, which is allowed to 4000. Half precision is ~3 decimal digits,
well below the margin separating retrieval candidates, and the full-precision
vector is still what is _stored_ — so a future change of index or distance
metric never requires re-embedding, which costs money per passage.

Two ways to disable that index silently, both written down where somebody will
read them: an `ORDER BY` that does not match the index expression exactly, and
an operator that does not match the opclass. Neither errors. Both turn
milliseconds into a sequential scan.

### Passages and queries are embedded differently

Measured, not assumed: the same sentence embedded as a `passage` and as a
`query` comes back at **cosine 0.84**, not 1.0.

Getting this wrong throws nothing. Search still returns ten plausible, ranked
results — just quietly worse, by an amount invisible without a benchmark. So
`embedMany` and `embedOne` **require** `inputType` and refuse to default. The
test fake refuses too, or a caller could forget and only find out in production.

### Hybrid search, fused by rank

Vector search finds passages that mean the same thing and is poor at exact
tokens — ask for `ERR_4021` and it returns passages about errors generally.
Keyword search finds `ERR_4021` at once and is useless when the documentation
says "delivery window" and the question says "how long until it arrives".

Fused with Reciprocal Rank Fusion rather than by adding scores, because cosine
(0.4–0.9) and `ts_rank_cd` (unbounded, length-dependent) are not comparable
numbers: adding them means whichever has larger magnitudes wins every time,
which is not a ranking decision anybody made.

### Returning nothing is a feature

A question with no answer in the knowledge base returns **nothing**. Retrieval
that always returns something produces an agent that always answers, and an
agent that always answers is confidently wrong the moment it is asked about
something it was never told.

The threshold reads the cosine similarity, not the fused score — a fused score
has no units, and its magnitude depends on how many results came back rather
than on how relevant they are.

Measured against the live model: relevant answers scored 0.42–0.59, "what is
the capital of France" fell below 0.35 and returned nothing. Tight, and
documented as model-specific: changing the model means re-measuring it.

### Versioning is what makes a model change survivable

`Agent.embeddingVersion` is the pointer retrieval reads. A migration writes
version _n+1_ alongside _n_, nothing searches it, and one `UPDATE` makes it
live. Half a migration is never half an index — it is a complete old index and
an incomplete new one nobody is looking at.

`reembedAgent` is resumable: each pass asks for chunks with no vector _at the
target version_, so a run that dies continues rather than restarting. The old
version is kept until explicitly discarded, because that is what a rollback
uses.

### Filtered ANN needs iterative scan

Every query is scoped to one namespace, and HNSW picks its candidates _before_
the filter applies — so a tenant holding a small share of the table can have
every candidate discarded and get nothing. `hnsw.iterative_scan` fixes that; it
and `ef_search` are set transaction-locally via `set_config`, so a pooled
connection never carries a raised `ef_search` into unrelated queries.

---

## Bugs found and fixed while building

**The configured embedding model was dead.** Described above.

**The `EMBEDDING` stage returned fields the target table does not have.**
`embeddingModel` and `embeddingVersion` are columns on `KnowledgeChunk`, not
`DataSource`, and the stage's return value is merged onto the data source — so
every document failed on a Prisma validation error. The fix is also the right
design: which model produced a vector belongs on the vector, and which version
is live belongs on the agent. A copy on the document would go stale the moment
a re-embedding ran.

**A finished document said "Waiting for the next stage."** `INDEXED` maps to
`null` in the stage-message table on purpose — it is the end of the pipeline,
not a stage waiting to be built — but the lookup used `??`, and `null ??
fallback` yields the fallback. Every completed document therefore claimed to be
waiting for something. Now `Object.hasOwn`, which distinguishes "no message
needed" from "a stage nobody has registered".

**The retrieval latency was measured rather than guessed**, which changed the
design: the transaction wrapper costs ~7ms against a local database and ~500ms
against one on another continent, entirely in round trips. Two `SET LOCAL`
statements became one `set_config` call in a batched transaction.

---

## Decisions worth remembering

| Decision                                             | Why                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| pgvector in the app's own database                   | Scope becomes a `WHERE` clause; no second store to disagree with          |
| Vectors in their own table, not on the chunk         | Re-embedding must not touch what is being searched                        |
| Store `vector`, index the `halfvec` cast             | 2048 > pgvector's 2000-dim index limit; re-embedding is expensive         |
| `Agent.embeddingVersion` as the live pointer         | Makes activation one atomic statement, and rollback a second one          |
| Versioning per agent, not globally                   | A model migration can proceed one agent at a time                         |
| `inputType` is required, never defaulted             | Passage and query embeddings differ at cosine 0.84 and fail silently      |
| Response matched by `index`, never by array position | A reordered batch attaches every vector to the wrong passage              |
| Batches of 32                                        | Measured 40× better per item than one call each; a failure costs only 32  |
| RRF, not score addition                              | Cosine and `ts_rank_cd` are not comparable numbers                        |
| Threshold on similarity, not the fused score         | A fused score has no units                                                |
| Nothing is returned below the threshold              | An agent that always answers is confidently wrong about what it never saw |
| `iterative_scan` for every filtered search           | A small namespace can have all its candidates discarded                   |
| `set_config(..., true)` in a batched transaction     | Transaction-local, and one round trip instead of four                     |
| Dimension checked at boot                            | Otherwise it surfaces as every insert failing inside a background job     |
| `410` is permanent and its message is shown          | A dead model retried four times looks like a network problem              |

---

## Tests

- `backend/tests/integration/retrieval.test.js` — 24 tests. The embedding
  _provider_ is a deterministic fake; **pgvector, the halfvec HNSW index, the
  cosine operator, the namespace filter and the SQL are all real**, because
  that is where the failures that matter live.

  Isolation gets the most attention: a query using only another tenant's
  vocabulary, the same attack through HTTP, another workspace's agent id, and
  one agent asking for another's content inside the same workspace — plus the
  keyword half separately, since it is a different query and needs its own
  filter.

  Also: the index reporting what is searchable versus awaiting, deletion
  removing vectors, re-embedding activating a new version while answers keep
  working, refusing to discard the live version, and a latency check over 600
  passages that would fail if the index stopped being used.

- `tests/helpers/fake-embeddings.js` — shared by the four pipeline suites,
  which now run to `INDEXED` rather than stopping short. It refuses a missing
  `inputType` exactly as the real client does.

Retrieval _quality_ is deliberately not asserted against the fake — it has no
semantics. Quality was measured against the live model and is recorded in
`docs/rag-architecture.md`.

**Backend: 721 tests passing** (26 files). Lint clean.

---

## Follow-ups

- **No query-embedding cache.** The same question asked twice pays twice, and
  the embedding call is the dominant latency wherever the database is close.
- **No re-ranker.** A cross-encoder over the fused top ~20 would measurably
  improve ordering, at the cost of another model call per search.
- **English stemming is hard-coded** in the full-text index and query. Non-
  English documentation gets keyword search that matches only exact word forms;
  the vector half is unaffected.
- **`ts_rank_cd` is not length-normalised**, so a long passage can out-rank a
  short exact match. RRF hides most of it, since only the rank survives.
- **8KB per passage.** A 200-page PDF is ~3MB of vectors. Worth knowing before
  promising unlimited uploads; `halfvec` storage would halve it at the cost of
  needing a re-embedding to undo.
- **No admin view of index health.** `indexStatus` exists per agent and is
  exposed to the tenant, but nothing shows an operator which tenants have
  documents awaiting embedding.
- **Index parameters are pgvector's defaults** (`m`, `ef_construction`), which
  are sensible to roughly a million vectors and untested beyond that here.
