-- Phase 32: keep planner statistics fresh on the two retrieval tables.
--
-- The chat load test found the vector search planned as a nested loop over
-- stale statistics: a workspace that had just ingested a few hundred chunks
-- was estimated at one row. The query no longer depends on that plan being
-- right (src/lib/vector-store.js), but a planner working from a table that
-- doubled since it last looked is a risk to every query on it.
--
-- Default autovacuum re-analyses after 50 rows + 10% of the table has changed.
-- These tables grow in bursts — one upload is hundreds of rows — so analyse
-- after 200 rows + 2% instead. Storage parameters only: no data or schema
-- change, nothing for Prisma's schema to describe, and safe for the previous
-- release to run against.
ALTER TABLE "knowledge_chunks" SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 200);
ALTER TABLE "chunk_embeddings" SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 200);
