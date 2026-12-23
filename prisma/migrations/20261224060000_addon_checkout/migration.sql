-- AlterTable
ALTER TABLE "checkout_sessions" ADD COLUMN     "add_on_id" UUID,
ADD COLUMN     "quantity" INTEGER NOT NULL DEFAULT 1,
ALTER COLUMN "plan_id" DROP NOT NULL,
ALTER COLUMN "plan_version_id" DROP NOT NULL;

