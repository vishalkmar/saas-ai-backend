-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "digested_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "id" UUID NOT NULL,
    "tenant_user_id" UUID,
    "admin_staff_id" UUID,
    "event_type" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notification_preferences_event_type_channel_idx" ON "notification_preferences"("event_type", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "notification_preferences_tenant_user_id_admin_staff_id_even_key" ON "notification_preferences"("tenant_user_id", "admin_staff_id", "event_type", "channel");

-- CreateIndex
CREATE INDEX "notifications_digested_at_created_at_idx" ON "notifications"("digested_at", "created_at");

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_tenant_user_id_fkey" FOREIGN KEY ("tenant_user_id") REFERENCES "tenant_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_admin_staff_id_fkey" FOREIGN KEY ("admin_staff_id") REFERENCES "admin_staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

