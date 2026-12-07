-- Phase 40.5: workspace permissions get their own namespace beside the
-- admin console's. A key is unique per side, not across both.
ALTER TABLE "permissions" ADD COLUMN "side" "RoleSide" NOT NULL DEFAULT 'ADMIN';

-- The seed's placeholder workspace permissions (group 'tenant') belong to the
-- workspace side; the boot-time sync replaces them with the catalogue.
UPDATE "permissions" SET "side" = 'TENANT' WHERE "group" = 'tenant';

DROP INDEX "permissions_key_key";
CREATE UNIQUE INDEX "permissions_side_key_key" ON "permissions"("side", "key");
