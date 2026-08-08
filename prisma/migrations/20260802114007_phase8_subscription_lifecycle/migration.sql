-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "ended_at" TIMESTAMP(3),
ADD COLUMN     "pending_amount_minor" INTEGER,
ADD COLUMN     "pending_billing_cycle" "BillingCycle",
ADD COLUMN     "pending_change_at" TIMESTAMP(3),
ADD COLUMN     "pending_plan_id" UUID,
ADD COLUMN     "pending_plan_version_id" UUID,
ADD COLUMN     "renewal_reminder_sent_at" TIMESTAMP(3),
ADD COLUMN     "trial_converted_at" TIMESTAMP(3),
ADD COLUMN     "trial_reminder_sent_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "tenant_credits" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'INR',
    "reason" TEXT NOT NULL,
    "invoice_id" UUID,
    "subscription_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_credits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tenant_credits_tenant_id_created_at_idx" ON "tenant_credits"("tenant_id", "created_at");

-- AddForeignKey
ALTER TABLE "tenant_credits" ADD CONSTRAINT "tenant_credits_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
