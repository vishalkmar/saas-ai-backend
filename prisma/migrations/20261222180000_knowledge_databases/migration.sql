-- AlterEnum
ALTER TYPE "DataSourceType" ADD VALUE 'DATABASE_TABLE';

-- AlterTable
ALTER TABLE "data_sources" ADD COLUMN     "knowledge_database_id" UUID;

-- CreateTable
CREATE TABLE "knowledge_databases" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "engine" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "port" INTEGER,
    "database" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "password" TEXT,
    "ssl" BOOLEAN NOT NULL DEFAULT false,
    "auth_source" TEXT,
    "ssh_host" TEXT,
    "ssh_port" INTEGER,
    "ssh_user" TEXT,
    "ssh_password" TEXT,
    "ssh_private_key" TEXT,
    "ssh_passphrase" TEXT,
    "ssh_host_key" TEXT,
    "status" TEXT NOT NULL DEFAULT 'CONNECTED',
    "writable" BOOLEAN NOT NULL DEFAULT false,
    "server_version" TEXT,
    "tables" JSONB NOT NULL DEFAULT '[]',
    "row_limit" INTEGER NOT NULL DEFAULT 2000,
    "interval" TEXT NOT NULL DEFAULT 'daily',
    "next_sync_at" TIMESTAMP(3),
    "last_synced_at" TIMESTAMP(3),
    "last_checked_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "knowledge_databases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "knowledge_databases_tenant_id_agent_id_idx" ON "knowledge_databases"("tenant_id", "agent_id");

-- CreateIndex
CREATE INDEX "knowledge_databases_next_sync_at_idx" ON "knowledge_databases"("next_sync_at");

-- AddForeignKey
ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_knowledge_database_id_fkey" FOREIGN KEY ("knowledge_database_id") REFERENCES "knowledge_databases"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_databases" ADD CONSTRAINT "knowledge_databases_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_databases" ADD CONSTRAINT "knowledge_databases_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

