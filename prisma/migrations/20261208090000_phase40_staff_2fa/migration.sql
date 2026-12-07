-- Phase 40.4: authenticator-app two-factor sign-in for staff.
ALTER TABLE "admin_staff" ADD COLUMN "totp_secret" TEXT;
ALTER TABLE "admin_staff" ADD COLUMN "totp_pending_secret" TEXT;
ALTER TABLE "admin_staff" ADD COLUMN "totp_enabled_at" TIMESTAMP(3);
ALTER TABLE "admin_staff" ADD COLUMN "totp_last_step" INTEGER;
ALTER TABLE "admin_staff" ADD COLUMN "totp_recovery_codes" TEXT[] DEFAULT ARRAY[]::TEXT[];
