-- CreateEnum
CREATE TYPE "LimitMode" AS ENUM ('HARD', 'OVERAGE', 'SOFT');

-- CreateTable
CREATE TABLE "plan_limits" (
    "id" UUID NOT NULL,
    "plan_version_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" BIGINT NOT NULL DEFAULT 0,
    "unlimited" BOOLEAN NOT NULL DEFAULT false,
    "mode" "LimitMode" NOT NULL DEFAULT 'HARD',
    "overage_unit" BIGINT NOT NULL DEFAULT 1,
    "overage_price_minor" INTEGER NOT NULL DEFAULT 0,
    "alert_percents" INTEGER[] DEFAULT ARRAY[80, 100]::INTEGER[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "plan_limits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_limit_overrides" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" BIGINT NOT NULL DEFAULT 0,
    "unlimited" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3),
    "approved_by_id" UUID,
    "quota_request_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenant_limit_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "add_ons" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "limit_key" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "price_minor" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'INR',
    "cycle" "BillingCycle" NOT NULL DEFAULT 'MONTHLY',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "add_ons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_add_ons" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "add_on_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "starts_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ends_at" TIMESTAMP(3),
    "subscription_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenant_add_ons_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plan_limits_plan_version_id_key_key" ON "plan_limits"("plan_version_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_limit_overrides_tenant_id_key_key" ON "tenant_limit_overrides"("tenant_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "add_ons_key_key" ON "add_ons"("key");

-- CreateIndex
CREATE INDEX "tenant_add_ons_tenant_id_idx" ON "tenant_add_ons"("tenant_id");

-- AddForeignKey
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_plan_version_id_fkey" FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_limit_overrides" ADD CONSTRAINT "tenant_limit_overrides_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_add_ons" ADD CONSTRAINT "tenant_add_ons_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_add_ons" ADD CONSTRAINT "tenant_add_ons_add_on_id_fkey" FOREIGN KEY ("add_on_id") REFERENCES "add_ons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Every existing plan version, as limits. The old columns meant "unlimited" at 0,
-- except call minutes, where 0 meant none. Limits that did not exist before are
-- unlimited on existing versions, so nothing a customer has today changes.
INSERT INTO "plan_limits" ("id", "plan_version_id", "key", "value", "unlimited", "mode", "overage_unit", "overage_price_minor", "updated_at")
SELECT gen_random_uuid(), v."id", l.key, l.value, l.unlimited, l.mode::"LimitMode", l.unit, l.price, now()
  FROM "plan_versions" v
  CROSS JOIN LATERAL (VALUES
    ('ai_agents',               GREATEST(v."max_agents", 0)::bigint,                     v."max_agents" <= 0,               'HARD', 1::bigint, 0),
    ('team_members',            GREATEST(v."max_team_members", 0)::bigint,               v."max_team_members" <= 0,         'HARD', 1::bigint, 0),
    ('data_sources',            GREATEST(v."max_data_sources", 0)::bigint,               v."max_data_sources" <= 0,         'HARD', 1::bigint, 0),
    ('storage_bytes',           GREATEST(v."storage_mb_quota", 0)::bigint * 1048576,     v."storage_mb_quota" <= 0,         'HARD', 1::bigint, 0),
    ('messages_per_period',     GREATEST(v."monthly_message_quota", 0)::bigint,          v."monthly_message_quota" <= 0,
                                CASE WHEN v."overage_per_1k_messages_minor" > 0 THEN 'OVERAGE' ELSE 'HARD' END, 1000::bigint, v."overage_per_1k_messages_minor"),
    ('call_minutes_per_period', GREATEST(v."monthly_call_minutes", 0)::bigint,           false,
                                CASE WHEN v."overage_per_call_minute_minor" > 0 THEN 'OVERAGE' ELSE 'HARD' END, 1::bigint, v."overage_per_call_minute_minor"),
    ('reports_per_period',      GREATEST(v."monthly_report_quota", 0)::bigint,           v."monthly_report_quota" <= 0,     'HARD', 1::bigint, 0),
    ('max_media_minutes',       GREATEST(v."max_media_minutes", 0)::bigint,              v."max_media_minutes" <= 0,        'HARD', 1::bigint, 0),
    ('bots',                        0::bigint, true, 'HARD', 1::bigint, 0),
    ('calling_agents',              0::bigint, true, 'HARD', 1::bigint, 0),
    ('knowledge_databases',         0::bigint, true, 'HARD', 1::bigint, 0),
    ('live_apis',                   0::bigint, true, 'HARD', 1::bigint, 0),
    ('integrations',                0::bigint, true, 'HARD', 1::bigint, 0),
    ('api_calls_per_period',        0::bigint, true, 'HARD', 1::bigint, 0),
    ('embedding_tokens_per_period', 0::bigint, true, 'HARD', 1::bigint, 0),
    ('pages_crawled_per_period',    0::bigint, true, 'HARD', 1::bigint, 0),
    ('max_file_bytes',              0::bigint, true, 'HARD', 1::bigint, 0),
    ('api_requests_per_minute',     0::bigint, true, 'HARD', 1::bigint, 0)
  ) AS l(key, value, unlimited, mode, unit, price)
ON CONFLICT DO NOTHING;
