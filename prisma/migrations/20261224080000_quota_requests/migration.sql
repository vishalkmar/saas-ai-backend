-- CreateTable
CREATE TABLE "quota_requests" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "current_value" BIGINT NOT NULL,
    "requested_value" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMP(3),
    "decision_note" TEXT,
    "granted_value" BIGINT,
    "expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quota_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "quota_requests_tenant_id_status_idx" ON "quota_requests"("tenant_id", "status");

-- CreateIndex
CREATE INDEX "quota_requests_status_created_at_idx" ON "quota_requests"("status", "created_at");

-- AddForeignKey
ALTER TABLE "quota_requests" ADD CONSTRAINT "quota_requests_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

