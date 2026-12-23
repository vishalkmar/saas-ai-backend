-- CreateTable
CREATE TABLE "alarms" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "metric" TEXT,
    "limit_key" TEXT,
    "agent_id" UUID,
    "window" TEXT NOT NULL DEFAULT 'DAY',
    "comparator" TEXT NOT NULL DEFAULT 'ABOVE',
    "threshold" DOUBLE PRECISION NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'INSUFFICIENT_DATA',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "last_value" DOUBLE PRECISION,
    "last_evaluated_at" TIMESTAMP(3),
    "last_changed_at" TIMESTAMP(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "alarms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alarm_events" (
    "id" UUID NOT NULL,
    "alarm_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "from_state" TEXT NOT NULL,
    "to_state" TEXT NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "threshold" DOUBLE PRECISION NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alarm_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "alarms_tenant_id_deleted_at_idx" ON "alarms"("tenant_id", "deleted_at");

-- CreateIndex
CREATE INDEX "alarms_enabled_deleted_at_idx" ON "alarms"("enabled", "deleted_at");

-- CreateIndex
CREATE INDEX "alarm_events_tenant_id_at_idx" ON "alarm_events"("tenant_id", "at");

-- AddForeignKey
ALTER TABLE "alarms" ADD CONSTRAINT "alarms_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alarm_events" ADD CONSTRAINT "alarm_events_alarm_id_fkey" FOREIGN KEY ("alarm_id") REFERENCES "alarms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alarm_events" ADD CONSTRAINT "alarm_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

