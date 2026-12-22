-- 2026-12-22: TLS options for a database an agent learns from.
ALTER TABLE "knowledge_databases" ADD COLUMN "ssl_verify" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "knowledge_databases" ADD COLUMN "ssl_ca" TEXT;
