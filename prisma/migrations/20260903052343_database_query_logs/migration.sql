-- CreateTable
CREATE TABLE "database_query_logs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "agent_id" UUID,
    "conversation_id" UUID,
    "question" TEXT NOT NULL,
    "sql" TEXT,
    "tables" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "outcome" TEXT NOT NULL,
    "blocked_reason" TEXT,
    "row_count" INTEGER,
    "duration_ms" INTEGER,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "database_query_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "database_query_logs_tenant_id_created_at_idx" ON "database_query_logs"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "database_query_logs_tenant_id_outcome_idx" ON "database_query_logs"("tenant_id", "outcome");

-- AddForeignKey
ALTER TABLE "database_query_logs" ADD CONSTRAINT "database_query_logs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "database_query_logs" ADD CONSTRAINT "database_query_logs_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

