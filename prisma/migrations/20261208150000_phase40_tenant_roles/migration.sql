-- Phase 40.6: a workspace's own custom roles.
ALTER TABLE "roles" ADD COLUMN "tenant_id" UUID;

ALTER TABLE "roles" ADD CONSTRAINT "roles_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "roles_tenant_id_idx" ON "roles"("tenant_id");
