-- Phase 40.4: a member of staff may hold several roles; their permissions add up.
CREATE TABLE "admin_staff_roles" (
    "admin_staff_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "admin_staff_roles_pkey" PRIMARY KEY ("admin_staff_id", "role_id")
);
CREATE INDEX "admin_staff_roles_role_id_idx" ON "admin_staff_roles"("role_id");
ALTER TABLE "admin_staff_roles" ADD CONSTRAINT "admin_staff_roles_admin_staff_id_fkey"
    FOREIGN KEY ("admin_staff_id") REFERENCES "admin_staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "admin_staff_roles" ADD CONSTRAINT "admin_staff_roles_role_id_fkey"
    FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The one custom role each person could hold until now carries over unchanged
-- (a Super Admin's was never in force, so it is not copied).
INSERT INTO "admin_staff_roles" ("admin_staff_id", "role_id")
SELECT "id", "custom_role_id" FROM "admin_staff"
WHERE "custom_role_id" IS NOT NULL AND "role" <> 'SUPER_ADMIN';

ALTER TABLE "admin_staff" DROP COLUMN "custom_role_id";
