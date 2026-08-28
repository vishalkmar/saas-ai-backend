-- AlterTable
ALTER TABLE "ingestion_jobs" ADD COLUMN     "progress" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "progress_note" TEXT;

-- AlterTable
ALTER TABLE "plan_versions" ADD COLUMN     "max_media_minutes" INTEGER NOT NULL DEFAULT 30;

