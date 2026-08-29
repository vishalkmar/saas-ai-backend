-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "embedding_version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "chunk_embeddings" (
    "chunk_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "embedding" vector(2048) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chunk_embeddings_pkey" PRIMARY KEY ("chunk_id","version")
);

-- CreateIndex
CREATE INDEX "chunk_embeddings_version_idx" ON "chunk_embeddings"("version");

-- AddForeignKey
ALTER TABLE "chunk_embeddings" ADD CONSTRAINT "chunk_embeddings_chunk_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "knowledge_chunks"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
--  The vector index, which Prisma cannot express.
-- ---------------------------------------------------------------------------
--
-- HNSW refuses a `vector` column above 2000 dimensions:
--
--     ERROR: column cannot have more than 2000 dimensions for hnsw index
--
-- and this model is fixed at 2048 with no truncation. The documented answer is
-- to index a `halfvec` cast, which is allowed up to 4000. Half precision is
-- ~3 decimal digits, which is well below the margin that separates one
-- retrieval candidate from another; the full-precision vector is still what is
-- stored, so changing index or distance metric later never needs re-embedding.
--
-- The ORDER BY in a query must use exactly this expression or the index is
-- ignored and the search becomes a sequential scan. See src/lib/vector-store.js.
CREATE INDEX "chunk_embeddings_hnsw"
  ON "chunk_embeddings"
  USING hnsw ((embedding::halfvec(2048)) halfvec_cosine_ops);

-- Keyword half of hybrid search (module 17.06).
--
-- `english` rather than `simple`: stemming is what makes "refunding" match a
-- passage that says "refunds", and without it the keyword half only helps on
-- exact word forms — which is precisely the case vector search already covers.
CREATE INDEX "knowledge_chunks_fts"
  ON "knowledge_chunks"
  USING gin (to_tsvector('english', content));
