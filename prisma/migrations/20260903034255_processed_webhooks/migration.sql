-- CreateTable
CREATE TABLE "processed_webhooks" (
    "id" UUID NOT NULL,
    "tenant_id" UUID,
    "provider" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_webhooks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "processed_webhooks_created_at_idx" ON "processed_webhooks"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "processed_webhooks_provider_external_id_key" ON "processed_webhooks"("provider", "external_id");

