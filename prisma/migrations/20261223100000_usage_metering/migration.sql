-- CreateEnum
CREATE TYPE "UsageFeature" AS ENUM ('CHAT', 'BOT', 'TRAINING', 'CALLING', 'API', 'REPORTS', 'INBOX', 'INTEGRATION', 'SYSTEM');

-- CreateEnum
CREATE TYPE "UsageActor" AS ENUM ('MEMBER', 'API_KEY', 'END_USER', 'SYSTEM');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "UsageMetric" ADD VALUE 'API_CALLS';
ALTER TYPE "UsageMetric" ADD VALUE 'PAGES_CRAWLED';
ALTER TYPE "UsageMetric" ADD VALUE 'MEDIA_MINUTES';
ALTER TYPE "UsageMetric" ADD VALUE 'BOT_SESSIONS';
ALTER TYPE "UsageMetric" ADD VALUE 'WEBHOOK_DELIVERIES';
ALTER TYPE "UsageMetric" ADD VALUE 'DATABASE_ROWS_READ';

-- AlterTable
ALTER TABLE "usage_records" ADD COLUMN     "actor_id" UUID,
ADD COLUMN     "actor_type" "UsageActor",
ADD COLUMN     "channel" TEXT,
ADD COLUMN     "feature" "UsageFeature" NOT NULL DEFAULT 'SYSTEM',
ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "period_start" TIMESTAMP(3),
ADD COLUMN     "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "resource_id" UUID,
ADD COLUMN     "resource_type" TEXT;

-- CreateTable
CREATE TABLE "usage_rollups_hourly" (
    "tenant_id" UUID NOT NULL,
    "bucket_start" TIMESTAMP(3) NOT NULL,
    "agent_id" UUID NOT NULL,
    "metric" "UsageMetric" NOT NULL,
    "feature" "UsageFeature" NOT NULL,
    "quantity" BIGINT NOT NULL DEFAULT 0,
    "cost_minor" BIGINT NOT NULL DEFAULT 0,
    "events" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_rollups_hourly_pkey" PRIMARY KEY ("tenant_id","bucket_start","agent_id","metric","feature")
);

-- CreateTable
CREATE TABLE "job_cursors" (
    "name" TEXT NOT NULL,
    "position" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "job_cursors_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE INDEX "usage_rollups_hourly_bucket_start_idx" ON "usage_rollups_hourly"("bucket_start");

-- CreateIndex
CREATE INDEX "usage_records_tenant_id_period_start_metric_idx" ON "usage_records"("tenant_id", "period_start", "metric");

-- CreateIndex
CREATE INDEX "usage_records_recorded_at_idx" ON "usage_records"("recorded_at");

-- CreateIndex
CREATE UNIQUE INDEX "usage_records_tenant_id_idempotency_key_key" ON "usage_records"("tenant_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "usage_rollups_hourly" ADD CONSTRAINT "usage_rollups_hourly_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Rows written before this migration were recorded when they occurred.
UPDATE "usage_records" SET "recorded_at" = "occurred_at";
