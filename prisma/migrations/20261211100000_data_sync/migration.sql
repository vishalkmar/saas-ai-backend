-- 2026-12-11: keeping an agent in step with the customer's platform.

ALTER TYPE "DataSourceType" ADD VALUE 'RECORD';

CREATE TABLE "data_syncs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "config" JSONB NOT NULL DEFAULT '{}',
    "secret" TEXT,
    "interval" TEXT,
    "delete_missing" BOOLEAN NOT NULL DEFAULT false,
    "next_run_at" TIMESTAMP(3),
    "last_run_at" TIMESTAMP(3),
    "last_result" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "data_syncs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "data_syncs_tenant_id_agent_id_idx" ON "data_syncs"("tenant_id", "agent_id");
CREATE INDEX "data_syncs_next_run_at_idx" ON "data_syncs"("next_run_at");

ALTER TABLE "data_syncs" ADD CONSTRAINT "data_syncs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "data_syncs" ADD CONSTRAINT "data_syncs_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "data_sources"
  ADD COLUMN "external_id" TEXT,
  ADD COLUMN "sync_id" UUID,
  ADD COLUMN "content_hash" TEXT;

CREATE UNIQUE INDEX "data_sources_sync_id_external_id_key" ON "data_sources"("sync_id", "external_id");

ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_sync_id_fkey" FOREIGN KEY ("sync_id") REFERENCES "data_syncs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
