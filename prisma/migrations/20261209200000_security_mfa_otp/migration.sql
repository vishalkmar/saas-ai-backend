-- Security phase: two-step sign-in for workspace people, and one-time email codes.

ALTER TABLE "tenant_users"
  ADD COLUMN "mfa_email_enabled_at" TIMESTAMP(3),
  ADD COLUMN "totp_secret" TEXT,
  ADD COLUMN "totp_pending_secret" TEXT,
  ADD COLUMN "totp_enabled_at" TIMESTAMP(3),
  ADD COLUMN "totp_last_step" INTEGER,
  ADD COLUMN "totp_recovery_codes" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "one_time_codes" (
    "id" UUID NOT NULL,
    "subject_type" "ActorType" NOT NULL,
    "subject_id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "binding_id" TEXT,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "one_time_codes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "one_time_codes_subject_type_subject_id_purpose_idx" ON "one_time_codes"("subject_type", "subject_id", "purpose");
CREATE INDEX "one_time_codes_expires_at_idx" ON "one_time_codes"("expires_at");
