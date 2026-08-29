# RAG architecture

How a customer's documents become answers: what is stored, how it is searched,
and where the sharp edges are.

Written for whoever has to answer **"why didn't the agent know that?"** — which
is nearly always one of: it was never embedded, it was below the threshold, or
it was in a different namespace.

---

## The shape of it

```
document → passages → vectors → search → passages → (Phase 18) an answer
           Phase 14   Phase 17   Phase 17
```

`EMBEDDING` is the last stage of the ingestion pipeline
(`docs/training-formats.md`). Once it runs, a data source reaches `INDEXED` and
the agent can answer from it. **A document that is chunked but not embedded is
invisible to retrieval** — `indexStatus` reports that as `awaiting`, and it is
the first thing to check.

| Concern            | Lives in                            |
| ------------------ | ----------------------------------- |
| Calling the model  | `src/lib/embeddings.js`             |
| Storing + querying | `src/lib/vector-store.js`           |
| The pipeline stage | `src/services/embedding.service.js` |
| Search             | `src/services/retrieval.service.js` |

---

## Where the vectors live

**pgvector, in the application's own database.** Not a separate vector service.

The whole retrieval problem here is _scoped_ search — one tenant, one agent —
and with the vectors next to the rows that describe them that scope is a `WHERE`
clause. With a separate service it is a second system holding a copy of which
chunks exist, and "the vector store and the database disagree" is a class of bug
that simply does not arise when there is one store.

### Schema

`chunk_embeddings` is keyed `(chunk_id, version)`, holding the vector, the model
that produced it and its dimension. It is **not** a column on
`knowledge_chunks`, for two reasons:

- **Re-embedding must not disturb what is being searched.** A new version is
  written alongside the old; nothing reads it until a pointer moves.
- 8KB per row stays out of the table every listing screen reads.

`Agent.embeddingVersion` is that pointer.

### The 2048-dimension problem

The model is `nvidia/nemotron-3-embed-1b`, fixed at **2048 dimensions** with no
truncation. pgvector refuses to index a `vector` column above 2000:

```
ERROR: column cannot have more than 2000 dimensions for hnsw index
```

The documented answer is to index a `halfvec` cast, allowed up to 4000:

```sql
CREATE INDEX chunk_embeddings_hnsw
  ON chunk_embeddings
  USING hnsw ((embedding::halfvec(2048)) halfvec_cosine_ops);
```

Half precision is ~3 decimal digits, far below the margin that separates one
retrieval candidate from another. The **full-precision vector is still what is
stored**, so changing index type or distance metric later never requires
re-embedding — which, at roughly a second per 32 passages and a bill per
passage, is the cost worth insuring against.

Storage: 2048 × 4 bytes ≈ **8KB per passage**. A 200-page PDF is ~400 passages,
so ~3MB. Worth knowing before promising a customer unlimited uploads.

### Two things that silently disable the index

1. **The `ORDER BY` must match the index expression exactly** — the same
   `::halfvec(2048)` cast, against a `halfvec` parameter. Order by the plain
   `vector` and Postgres returns _correct_ results by scanning every row. It is
   a hundred times slower and looks like "search got slow" months later.
2. **The operator must match the opclass.** `<=>` is cosine, `<->` is L2.
   Mixing them is not an error; it is a differently-ordered result set.

### Filtered search needs iterative scan

Every query is scoped to one namespace, and HNSW picks its nearest candidates
_before_ the filter is applied. A tenant holding a small share of the table can
have every candidate discarded and get nothing back.

`hnsw.iterative_scan = relaxed_order` makes the index keep going until enough
rows survive the filter. It and `hnsw.ef_search` are set with
`set_config(..., true)` — transaction-local, so a pooled connection never
carries a raised `ef_search` into unrelated queries.

---

## Passages and queries are embedded differently

The single most consequential detail here, and invisible when wrong.

Retrieval models are trained asymmetrically. The same sentence embedded as a
`passage` and as a `query` comes back as two different vectors — **measured at
cosine 0.84** against this model, not 1.0.

Embed a query as a passage and nothing errors. Search still returns ten results,
ranked, entirely plausible. They are just worse, by an amount nobody can see
without a benchmark. `embedMany` and `embedOne` therefore **require**
`inputType` and refuse to guess.

---

## Hybrid search

Two halves, because they fail differently:

- **Vector** finds passages that _mean_ the same thing, and is poor at exact
  tokens. Ask for `ERR_4021` and it returns passages about errors in general.
- **Keyword** (`websearch_to_tsquery`, English stemming) finds `ERR_4021`
  immediately, and is useless when the documentation says "delivery window" and
  the question says "how long until it arrives".

Real questions are a mixture, so both run in parallel and their results are
fused. Each covers the other's blind spot, and the blind spots are the cases
people complain about.

### Reciprocal Rank Fusion, not score addition

The two produce numbers that are not comparable — cosine sits in a narrow band
around 0.4–0.9, `ts_rank_cd` is unbounded and depends on document length. Adding
or averaging them means whichever happens to have larger numbers wins every
time, which is not a ranking decision anybody made.

RRF discards magnitudes and keeps only ranks:

```
score = Σ 1 / (60 + rank)
```

A passage ranked first by one half and fifteenth by the other beats one ranked
fourth by both — which is right: agreement between two methods is weak evidence,
a strong result from either is strong evidence.

### The threshold matters more than the ranking

**A question with no answer in the knowledge base must return nothing.**

Retrieval that always returns something produces an agent that always answers,
and an agent that always answers is confidently wrong the moment it is asked
about something it was never told. `RAG_MIN_SCORE` (default `0.35`) is the
cut-off.

It is applied to the **cosine similarity**, not the fused score. A fused score
has no units — its magnitude depends on how many results came back, not on how
relevant they are. "Is this passage actually about the question" is a question
only similarity can answer.

A keyword-only hit has no similarity and is kept: it matched the words the
person typed, which is its own evidence.

### Choosing the threshold

This model's cosine range is compressed. Measured against a five-passage corpus:

| Query                                       | Best score | Correct?          |
| ------------------------------------------- | ---------- | ----------------- |
| "how long do I have to send something back" | 0.42       | yes               |
| "when does the warehouse ship"              | 0.48       | yes               |
| "ERR_4021"                                  | 0.59       | yes               |
| "what is the capital of France"             | < 0.35     | correctly nothing |

`0.35` separates them, but not by much — a genuinely relevant passage scored
0.36. **The threshold is model-specific**: changing `EMBED_MODEL` means
re-measuring it, because a model whose scores sit higher would return rubbish at
0.35 and one whose scores sit lower would return nothing.

---

## Re-embedding without corrupting the live index

An embedding model is not forever. This phase began by finding the configured
one — `nvidia/nv-embedqa-e5-v5` — had reached end of life three days earlier and
was returning `410 Gone`. Vectors from two models are not comparable, so the
answer is never "start writing the new ones into the same index".

```
1. reembedAgent() writes version n+1 alongside n   ← nothing reads it
2. UPDATE agents SET embedding_version = n+1        ← one statement, atomic
3. discardEmbeddingVersion(n) when satisfied        ← rollback until then
```

Half a migration is therefore never half an index: it is a complete old index
and an incomplete new one nobody is looking at.

`reembedAgent` is **resumable** — each pass asks for chunks with no vector _at
the target version_, so a run that dies continues rather than restarting.

Versioning is per agent so a model migration can proceed one agent at a time. A
fleet-wide flip would need every vector rewritten first.

---

## Latency

Measured on this project, ~600 passages, median of ten runs:

| Step                          | Local Postgres    | Neon (another continent) |
| ----------------------------- | ----------------- | ------------------------ |
| Embedding one query           | ~300–700ms        | same (it is an API call) |
| Vector search                 | ~45ms             | ~840ms                   |
| The transaction wrapper       | +7ms              | +500ms                   |
| **Total for a hybrid search** | **~50ms + embed** | ~1.4s + embed            |

Two things follow:

- **The embedding round trip dominates** wherever the database is close. It is
  one network call and cannot be avoided; caching embeddings of repeated queries
  is the obvious optimisation and is not built.
- **The database round trip dominates when it is far away.** The 500ms wrapper
  cost is four round trips to Singapore from a development machine, not a design
  problem — in production the API sits beside the database. Deployments that
  want the last few milliseconds can set the two GUCs in the connection string's
  `options` instead.

`RAG_EF_SEARCH` (default 120, above pgvector's 40) trades latency for recall.
Raise it if filtered searches feel like they are missing things.

---

## Isolation

**A retrieval leak is the worst bug this product can have.** It does not throw,
it does not log, and it does not look wrong: one customer's agent answers using
another customer's documents, fluently and with a citation.

Three independent things prevent it:

1. `namespace` on every chunk — `t_<tenantId>:a_<agentId>`, written at chunking.
2. Explicit `tenant_id` **and** `agent_id` predicates in both halves of the
   search. Each half is a separate query, so one of them getting it right is not
   enough.
3. The Prisma tenant-scope extension, which refuses an unscoped query on a
   tenant-scoped model.

`tests/integration/retrieval.test.js` attacks this from the outside: a query
using only another tenant's vocabulary, the same through HTTP, another
workspace's agent id, and one agent asking for another's content in the same
workspace.

---

## Configuration

| Variable           | Default                      | What it does                                         |
| ------------------ | ---------------------------- | ---------------------------------------------------- |
| `EMBED_MODEL`      | `nvidia/nemotron-3-embed-1b` | Changing it needs a migration and a re-embedding run |
| `EMBED_DIM`        | `2048`                       | Must match the model **and** the column              |
| `EMBED_TIMEOUT_MS` | `60000`                      | Per batch                                            |
| `RAG_TOP_K`        | `6`                          | Passages returned                                    |
| `RAG_MIN_SCORE`    | `0.35`                       | Below this, nothing is returned — model-specific     |
| `RAG_CANDIDATES`   | `60`                         | Fetched per half before fusion                       |
| `RAG_EF_SEARCH`    | `120`                        | HNSW breadth; recall against latency                 |

`EMBED_DIM` disagreeing with the column is checked at boot by
`assertVectorDimension()`. Without that check it surfaces as every insert
failing inside a background job — "ingestion is broken" rather than "the
configuration and the schema disagree".

---

## Not yet

- **No query-embedding cache.** The same question asked twice pays twice.
- **No re-ranker.** A cross-encoder over the fused top ~20 would measurably
  improve ordering, at the cost of another model call per search.
- **`ts_rank_cd` is not normalised by document length**, so a long passage can
  out-rank a short exact match. RRF hides most of this, since only the rank
  survives.
- **English stemming is hard-coded** in both the index and the query. A customer
  whose documentation is not in English gets keyword search that only matches
  exact word forms; the vector half still works.
- **No index tuning.** `m` and `ef_construction` are pgvector's defaults, which
  are sensible up to roughly a million vectors.
- **Storage is not reclaimed automatically** after a re-embedding.
  `discardEmbeddingVersion` is a manual call, deliberately — the old version is
  what a rollback uses.
