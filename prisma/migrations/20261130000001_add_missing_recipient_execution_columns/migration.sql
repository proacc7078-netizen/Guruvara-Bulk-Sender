-- Phase K1 — Additive migration to align migration-created schema with current Prisma schema.
-- Adds missing columns to Recipient and CampaignExecutionRecipient tables.
-- Non-destructive: only additive column additions and index creation.

-- ============================================================
-- Recipient: add lastMessageAt (nullable DateTime)
-- ============================================================
ALTER TABLE "Recipient" ADD COLUMN "lastMessageAt" DATETIME;

-- ============================================================
-- CampaignExecutionRecipient: add all missing columns
-- ============================================================
-- status: delivery status, default PENDING
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'PENDING';

-- providerMessageId: WhatsApp provider message identifier
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "providerMessageId" TEXT;

-- errorCode: provider error code (e.g., 401, 429, 409)
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "errorCode" TEXT;

-- errorMessage: provider error message
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "errorMessage" TEXT;

-- attemptCount: number of delivery attempts, default 0
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0;

-- nextAttemptAt: scheduled time for next retry attempt
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "nextAttemptAt" DATETIME;

-- sentAt: local timestamp when message was sent
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "sentAt" DATETIME;

-- deliveredAt: webhook delivery timestamp
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "deliveredAt" DATETIME;

-- readAt: webhook read timestamp
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "readAt" DATETIME;

-- webhookErrorCode: error code from webhook
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "webhookErrorCode" TEXT;

-- webhookErrorMessage: error message from webhook
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "webhookErrorMessage" TEXT;

-- updatedAt: last update timestamp, default now, updated by Prisma on each write
ALTER TABLE "CampaignExecutionRecipient" ADD COLUMN "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- ============================================================
-- CampaignExecutionRecipient: add missing indexes
-- ============================================================
CREATE INDEX "CampaignExecutionRecipient_status_idx" ON "CampaignExecutionRecipient"("status");
CREATE INDEX "CampaignExecutionRecipient_nextAttemptAt_idx" ON "CampaignExecutionRecipient"("nextAttemptAt");
CREATE INDEX "CampaignExecutionRecipient_providerMessageId_idx" ON "CampaignExecutionRecipient"("providerMessageId");