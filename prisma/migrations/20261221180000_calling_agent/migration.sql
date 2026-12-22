-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "purpose" TEXT NOT NULL DEFAULT 'CHAT';

-- CreateTable
CREATE TABLE "calling_agents" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "company_name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "purpose" TEXT NOT NULL DEFAULT 'LEAD',
    "language" TEXT NOT NULL DEFAULT 'en-IN',
    "voice" TEXT NOT NULL,
    "tone" TEXT NOT NULL DEFAULT 'friendly',
    "opening" TEXT NOT NULL DEFAULT '',
    "instructions" TEXT NOT NULL DEFAULT '',
    "questions" JSONB NOT NULL DEFAULT '[]',
    "voicemail_message" TEXT,
    "transfer_number" TEXT,
    "record_calls" BOOLEAN NOT NULL DEFAULT false,
    "max_call_minutes" INTEGER NOT NULL DEFAULT 5,
    "window_start" INTEGER NOT NULL DEFAULT 10,
    "window_end" INTEGER NOT NULL DEFAULT 19,
    "days" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[],
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "max_attempts" INTEGER NOT NULL DEFAULT 2,
    "retry_minutes" INTEGER NOT NULL DEFAULT 120,
    "phone_mode" TEXT NOT NULL DEFAULT 'NONE',
    "account_sid" TEXT,
    "auth_token" TEXT,
    "from_number" TEXT,
    "phone_checked_at" TIMESTAMP(3),
    "approval" TEXT NOT NULL DEFAULT 'NONE',
    "approval_note" TEXT,
    "requested_at" TIMESTAMP(3),
    "platform_number" TEXT,
    "max_concurrent" INTEGER NOT NULL DEFAULT 2,
    "daily_call_limit" INTEGER NOT NULL DEFAULT 100,
    "monthly_minute_cap" INTEGER,
    "allowed_prefixes" TEXT[] DEFAULT ARRAY['+91']::TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calling_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_campaigns" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "calling_agent_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'LEAD',
    "brief" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "start_at" TIMESTAMP(3),
    "consent_at" TIMESTAMP(3),
    "consent_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "call_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "phone_calls" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "calling_agent_id" UUID NOT NULL,
    "campaign_id" UUID,
    "direction" TEXT NOT NULL DEFAULT 'OUTBOUND',
    "contact_name" TEXT,
    "phone" TEXT,
    "context" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "scheduled_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "duration_seconds" INTEGER NOT NULL DEFAULT 0,
    "billed_minutes" INTEGER NOT NULL DEFAULT 0,
    "provider_call_id" TEXT,
    "recording_sid" TEXT,
    "transcript" JSONB NOT NULL DEFAULT '[]',
    "silent_turns" INTEGER NOT NULL DEFAULT 0,
    "outcome" TEXT,
    "outcome_by" TEXT,
    "converted" BOOLEAN,
    "sentiment" TEXT,
    "summary" TEXT,
    "collected" JSONB NOT NULL DEFAULT '{}',
    "callback_note" TEXT,
    "notes" TEXT,
    "end_reason" TEXT,
    "error" TEXT,
    "tokens_in" INTEGER NOT NULL DEFAULT 0,
    "tokens_out" INTEGER NOT NULL DEFAULT 0,
    "ai_cost" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "phone_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "do_not_call" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "phone" TEXT NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "do_not_call_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "calling_agents_tenant_id_key" ON "calling_agents"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "calling_agents_agent_id_key" ON "calling_agents"("agent_id");

-- CreateIndex
CREATE UNIQUE INDEX "calling_agents_platform_number_key" ON "calling_agents"("platform_number");

-- CreateIndex
CREATE INDEX "call_campaigns_tenant_id_created_at_idx" ON "call_campaigns"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "phone_calls_provider_call_id_key" ON "phone_calls"("provider_call_id");

-- CreateIndex
CREATE INDEX "phone_calls_tenant_id_created_at_idx" ON "phone_calls"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "phone_calls_calling_agent_id_status_scheduled_at_idx" ON "phone_calls"("calling_agent_id", "status", "scheduled_at");

-- CreateIndex
CREATE INDEX "phone_calls_campaign_id_idx" ON "phone_calls"("campaign_id");

-- CreateIndex
CREATE UNIQUE INDEX "do_not_call_tenant_id_phone_key" ON "do_not_call"("tenant_id", "phone");

-- AddForeignKey
ALTER TABLE "calling_agents" ADD CONSTRAINT "calling_agents_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calling_agents" ADD CONSTRAINT "calling_agents_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_campaigns" ADD CONSTRAINT "call_campaigns_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_campaigns" ADD CONSTRAINT "call_campaigns_calling_agent_id_fkey" FOREIGN KEY ("calling_agent_id") REFERENCES "calling_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_calling_agent_id_fkey" FOREIGN KEY ("calling_agent_id") REFERENCES "calling_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "phone_calls" ADD CONSTRAINT "phone_calls_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "call_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "do_not_call" ADD CONSTRAINT "do_not_call_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

