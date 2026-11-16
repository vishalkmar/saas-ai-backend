-- Phase 28: Reports Generator.
--
-- The `reports` table has existed since Phase 1. This adds what generating,
-- storing and re-downloading a report actually needs. Every column is nullable
-- or defaulted, so the migration is safe on a populated table.

ALTER TABLE "reports"
  ADD COLUMN "source"       TEXT NOT NULL DEFAULT 'workspace',
  ADD COLUMN "file_key"     TEXT,
  ADD COLUMN "size_bytes"   INTEGER,
  ADD COLUMN "summary"      TEXT,
  ADD COLUMN "query_plan"   JSONB,
  ADD COLUMN "attempts"     INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "started_at"   TIMESTAMP(3),
  ADD COLUMN "completed_at" TIMESTAMP(3);

-- The in-flight check and the monthly quota both filter on tenant and status.
CREATE INDEX "reports_tenant_id_status_idx" ON "reports"("tenant_id", "status");
