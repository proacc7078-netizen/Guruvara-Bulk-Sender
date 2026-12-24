-- Phase C — missing columns from schema drift
-- Adds providerAuthFailed to ProviderState and hold fields to CampaignExecution.
-- Non-destructive: additive column additions with safe defaults only.

-- providerAuthFailed: persistent provider auth/permission block (401/403).
-- Default false preserves existing behaviour; only set to true on definitive auth failure.
ALTER TABLE "ProviderState" ADD COLUMN "providerAuthFailed" BOOLEAN NOT NULL DEFAULT false;

-- CampaignExecution persistent execution hold fields.
-- All nullable: hold is absent unless explicitly applied by the system or an admin.
ALTER TABLE "CampaignExecution" ADD COLUMN "holdReason" TEXT;
ALTER TABLE "CampaignExecution" ADD COLUMN "holdAt" DATETIME;
ALTER TABLE "CampaignExecution" ADD COLUMN "holdActorId" TEXT;