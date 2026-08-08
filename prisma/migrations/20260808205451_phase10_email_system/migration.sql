-- AlterTable
ALTER TABLE "email_logs" ADD COLUMN     "category" TEXT NOT NULL DEFAULT 'transactional',
ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "last_attempt_at" TIMESTAMP(3),
ADD COLUMN     "next_retry_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "email_suppressions" (
    "id" UUID NOT NULL,
    "email" CITEXT NOT NULL,
    "category" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'unsubscribed',
    "source" TEXT NOT NULL DEFAULT 'recipient',
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "email_suppressions_email_idx" ON "email_suppressions"("email");

-- CreateIndex
CREATE UNIQUE INDEX "email_suppressions_email_category_key" ON "email_suppressions"("email", "category");

-- CreateIndex
CREATE UNIQUE INDEX "email_logs_idempotency_key_key" ON "email_logs"("idempotency_key");

