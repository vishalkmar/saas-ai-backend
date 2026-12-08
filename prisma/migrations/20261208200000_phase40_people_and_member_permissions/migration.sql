-- Phase 40.8: contact numbers, temporary passwords for workspace members, and
-- per-member exceptions to a workspace role.
ALTER TABLE "admin_staff" ADD COLUMN "phone" TEXT;

ALTER TABLE "tenant_users" ADD COLUMN "phone" TEXT;
ALTER TABLE "tenant_users" ADD COLUMN "must_change_password" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "tenant_user_permissions" (
    "tenant_user_id" UUID NOT NULL,
    "permission_id" UUID NOT NULL,
    "effect" "PermissionEffect" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_user_permissions_pkey" PRIMARY KEY ("tenant_user_id","permission_id")
);

CREATE INDEX "tenant_user_permissions_permission_id_idx" ON "tenant_user_permissions"("permission_id");

ALTER TABLE "tenant_user_permissions" ADD CONSTRAINT "tenant_user_permissions_tenant_user_id_fkey" FOREIGN KEY ("tenant_user_id") REFERENCES "tenant_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tenant_user_permissions" ADD CONSTRAINT "tenant_user_permissions_permission_id_fkey" FOREIGN KEY ("permission_id") REFERENCES "permissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
