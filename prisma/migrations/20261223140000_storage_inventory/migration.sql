-- CreateEnum
CREATE TYPE "StorageCategory" AS ENUM ('TRAINING_FILE', 'LEARNED_TEXT', 'VECTORS', 'PARSED_COPY', 'BOT_MEDIA', 'BOT_FLOW', 'CALL_RECORDING', 'REPORT', 'BRANDING', 'CONVERSATIONS');

-- CreateEnum
CREATE TYPE "ContentClass" AS ENUM ('PDF', 'DOCUMENT', 'SPREADSHEET', 'PRESENTATION', 'IMAGE', 'AUDIO', 'VIDEO', 'WEB_PAGE', 'TEXT', 'DATABASE', 'RECORD', 'JSON', 'OTHER');

-- CreateTable
CREATE TABLE "storage_objects" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "agent_id" UUID,
    "category" "StorageCategory" NOT NULL,
    "content_class" "ContentClass" NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "owner_type" TEXT NOT NULL,
    "owner_id" UUID NOT NULL,
    "name" TEXT,
    "storage_key" TEXT,
    "provider" TEXT,
    "created_by_type" "UsageActor",
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "storage_objects_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "storage_objects_tenant_id_deleted_at_idx" ON "storage_objects"("tenant_id", "deleted_at");

-- CreateIndex
CREATE INDEX "storage_objects_tenant_id_agent_id_idx" ON "storage_objects"("tenant_id", "agent_id");

-- CreateIndex
CREATE INDEX "storage_objects_tenant_id_created_at_idx" ON "storage_objects"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "storage_objects_owner_type_owner_id_category_key" ON "storage_objects"("owner_type", "owner_id", "category");

-- AddForeignKey
ALTER TABLE "storage_objects" ADD CONSTRAINT "storage_objects_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

