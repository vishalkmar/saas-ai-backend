-- Phase 38: Bots. Visual flows that run before the AI agent on a channel,
-- their per-contact sessions, plus conversation assignment and internal notes
-- (which both a bot step and the inbox write). Additive only.

-- CreateEnum
CREATE TYPE "BotStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- CreateEnum
CREATE TYPE "BotTrigger" AS ENUM ('KEYWORD', 'DEFAULT');

-- CreateEnum
CREATE TYPE "BotSessionStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'EXPIRED', 'FAILED', 'STOPPED');

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "assigned_to_id" UUID;

-- CreateTable
CREATE TABLE "conversation_notes" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "author_id" UUID,
    "source" TEXT NOT NULL DEFAULT 'user',
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bots" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "channel_type" "Channel" NOT NULL,
    "trigger_type" "BotTrigger" NOT NULL DEFAULT 'KEYWORD',
    "triggers" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "match_mode" TEXT NOT NULL DEFAULT 'exact',
    "all_channels" BOOLEAN NOT NULL DEFAULT true,
    "integration_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "completion_wait_minutes" INTEGER NOT NULL DEFAULT 1,
    "status" "BotStatus" NOT NULL DEFAULT 'DRAFT',
    "draft_flow" JSONB NOT NULL,
    "published_flow" JSONB,
    "published_at" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "bots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bot_sessions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "bot_id" UUID NOT NULL,
    "conversation_id" UUID,
    "channel" "Channel" NOT NULL,
    "integration_id" UUID,
    "contact_id" TEXT NOT NULL,
    "contact_name" TEXT,
    "status" "BotSessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "bot_version" INTEGER NOT NULL DEFAULT 0,
    "waiting_node_id" TEXT,
    "delay_node_id" TEXT,
    "resume_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "variables" JSONB NOT NULL DEFAULT '{}',
    "log" JSONB NOT NULL DEFAULT '[]',
    "error" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "bot_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "conversation_notes_conversation_id_created_at_idx" ON "conversation_notes"("conversation_id", "created_at");

-- CreateIndex
CREATE INDEX "bots_tenant_id_channel_type_status_deleted_at_idx" ON "bots"("tenant_id", "channel_type", "status", "deleted_at");

-- CreateIndex
CREATE INDEX "bot_sessions_tenant_id_channel_contact_id_status_idx" ON "bot_sessions"("tenant_id", "channel", "contact_id", "status");

-- CreateIndex
CREATE INDEX "bot_sessions_bot_id_started_at_idx" ON "bot_sessions"("bot_id", "started_at");

-- CreateIndex
CREATE INDEX "bot_sessions_status_resume_at_idx" ON "bot_sessions"("status", "resume_at");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_assigned_to_id_fkey" FOREIGN KEY ("assigned_to_id") REFERENCES "tenant_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_notes" ADD CONSTRAINT "conversation_notes_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_notes" ADD CONSTRAINT "conversation_notes_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_notes" ADD CONSTRAINT "conversation_notes_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "tenant_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bots" ADD CONSTRAINT "bots_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bot_sessions" ADD CONSTRAINT "bot_sessions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bot_sessions" ADD CONSTRAINT "bot_sessions_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bot_sessions" ADD CONSTRAINT "bot_sessions_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

