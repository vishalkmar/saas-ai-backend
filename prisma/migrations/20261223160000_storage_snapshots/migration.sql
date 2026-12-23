-- CreateTable
CREATE TABLE "storage_snapshots" (
    "snapshot_date" DATE NOT NULL,
    "tenant_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "category" "StorageCategory" NOT NULL,
    "content_class" "ContentClass" NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "objects" INTEGER NOT NULL DEFAULT 0,
    "approximate" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "storage_snapshots_pkey" PRIMARY KEY ("snapshot_date","tenant_id","agent_id","category","content_class")
);

-- CreateTable
CREATE TABLE "storage_orphans" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "tenant_id" UUID,
    "first_seen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMP(3),

    CONSTRAINT "storage_orphans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "storage_snapshots_tenant_id_snapshot_date_idx" ON "storage_snapshots"("tenant_id", "snapshot_date");

-- CreateIndex
CREATE UNIQUE INDEX "storage_orphans_provider_key_key" ON "storage_orphans"("provider", "key");

-- AddForeignKey
ALTER TABLE "storage_snapshots" ADD CONSTRAINT "storage_snapshots_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

