-- Phase 39: the Inbox. Per-conversation state the list sorts, filters and
-- counts on, so the inbox never has to read every message to draw itself.
-- Additive, with defaults; the previous release ignores these columns.

ALTER TABLE "conversations"
  ADD COLUMN "human_takeover"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "is_spam"              BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "last_message_at"      TIMESTAMP(3),
  ADD COLUMN "last_message_preview" TEXT,
  ADD COLUMN "last_read_at"         TIMESTAMP(3),
  ADD COLUMN "pinned_at"            TIMESTAMP(3),
  ADD COLUMN "tags"                 TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "unread_count"         INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "conversations_tenant_id_last_message_at_idx" ON "conversations"("tenant_id", "last_message_at");

-- Backfill: the latest message of every existing conversation. Existing
-- threads count as already read — the inbox opening with every conversation
-- the workspace ever had marked "New" would bury the ones that are.
UPDATE "conversations" AS c
SET "last_message_at"      = m."created_at",
    "last_message_preview" = LEFT(m."content", 200),
    "last_read_at"         = m."created_at"
FROM (
  SELECT DISTINCT ON ("conversation_id") "conversation_id", "created_at", "content"
  FROM "messages"
  ORDER BY "conversation_id", "created_at" DESC
) AS m
WHERE m."conversation_id" = c."id";
