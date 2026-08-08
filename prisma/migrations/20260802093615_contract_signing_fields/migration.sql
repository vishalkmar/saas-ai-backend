-- AlterTable
ALTER TABLE "contracts" ADD COLUMN     "reminder_t30_sent_at" TIMESTAMP(3),
ADD COLUMN     "reminder_t7_sent_at" TIMESTAMP(3),
ADD COLUMN     "signed_ip_address" TEXT,
ADD COLUMN     "signed_user_agent" TEXT,
ADD COLUMN     "signing_token_expires_at" TIMESTAMP(3),
ADD COLUMN     "signing_token_hash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "contracts_signing_token_hash_key" ON "contracts"("signing_token_hash");

