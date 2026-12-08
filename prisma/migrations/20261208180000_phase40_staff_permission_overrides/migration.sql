-- Phase 40.7: per-person exceptions to what a member of staff's roles grant.
CREATE TYPE "PermissionEffect" AS ENUM ('ALLOW', 'DENY');

CREATE TABLE "admin_staff_permissions" (
    "admin_staff_id" UUID NOT NULL,
    "permission_id" UUID NOT NULL,
    "effect" "PermissionEffect" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_staff_permissions_pkey" PRIMARY KEY ("admin_staff_id","permission_id")
);

CREATE INDEX "admin_staff_permissions_permission_id_idx" ON "admin_staff_permissions"("permission_id");

ALTER TABLE "admin_staff_permissions" ADD CONSTRAINT "admin_staff_permissions_admin_staff_id_fkey" FOREIGN KEY ("admin_staff_id") REFERENCES "admin_staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "admin_staff_permissions" ADD CONSTRAINT "admin_staff_permissions_permission_id_fkey" FOREIGN KEY ("permission_id") REFERENCES "permissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
