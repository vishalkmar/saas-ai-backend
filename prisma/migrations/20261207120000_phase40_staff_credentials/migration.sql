-- Phase 40.3: staff sign in with a Login ID, get temporary passwords, and lock after repeated failures.
ALTER TABLE "admin_staff" ADD COLUMN "login_id" CITEXT;
ALTER TABLE "admin_staff" ADD COLUMN "must_change_password" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "admin_staff" ADD COLUMN "password_changed_at" TIMESTAMP(3);
ALTER TABLE "admin_staff" ADD COLUMN "failed_login_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "admin_staff" ADD COLUMN "locked_until" TIMESTAMP(3);
CREATE UNIQUE INDEX "admin_staff_login_id_key" ON "admin_staff"("login_id");
