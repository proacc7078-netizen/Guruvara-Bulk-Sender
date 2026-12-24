-- Step 2 - core sending safety.
-- Adds global STOP state, in-flight request tracking, recipient suppression,
-- and per-execution repeat approval. Non-destructive: new tables + one
-- additive column with a default.

CREATE TABLE "GlobalStop" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
    "active" BOOLEAN NOT NULL DEFAULT false,
    "state" TEXT NOT NULL DEFAULT 'INACTIVE',
    "reason" TEXT,
    "actorUserId" TEXT,
    "startedAt" DATETIME,
    "endedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO "GlobalStop" ("id", "active", "state")
VALUES ('singleton', false, 'INACTIVE');

CREATE TABLE "InFlightRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "executionId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'IN_FLIGHT',
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" DATETIME
);

CREATE INDEX "InFlightRequest_state_idx" ON "InFlightRequest"("state");
CREATE INDEX "InFlightRequest_startedAt_idx" ON "InFlightRequest"("startedAt");

CREATE TABLE "RecipientSuppression" (
    "recipientId" TEXT NOT NULL PRIMARY KEY,
    "reason" TEXT NOT NULL,
    "source" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE "CampaignExecution" ADD COLUMN "allowRepeat" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "RecipientSendClaim" (
    "campaignId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "executionId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("campaignId", "recipientId")
);