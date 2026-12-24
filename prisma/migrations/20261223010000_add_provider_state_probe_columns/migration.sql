-- Add the Phase 4.6B probe ownership columns required by the current schema
-- and cooldown.service.ts. The historical 20261126000000_provider_state migration
-- created ProviderState without them.
ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeOwner" TEXT;
ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeEpoch" INTEGER NOT NULL DEFAULT 0;