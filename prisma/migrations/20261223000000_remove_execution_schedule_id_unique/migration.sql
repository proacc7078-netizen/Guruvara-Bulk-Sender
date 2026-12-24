-- Remove the historical UNIQUE constraint on CampaignExecution.scheduleId.
--
-- The historical migration 20260919000000_execution_foundation created this
-- table with "scheduleId" TEXT UNIQUE. The current schema intentionally allows
-- multiple executions per schedule (reruns and rerun-failed runs), so the
-- constraint must be removed. SQLite cannot drop a UNIQUE constraint with ALTER
-- TABLE, so the table is rebuilt.
--
-- Run with foreign keys OFF so the child CampaignExecutionRecipient rows are not
-- cascade-deleted when CampaignExecution is dropped. The PRAGMA must be outside
-- any transaction; Prisma's runner transaction behavior is verified on a
-- disposable copy before use.
PRAGMA foreign_keys = OFF;

BEGIN;

CREATE TABLE "new_CampaignExecution" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "campaignId" TEXT NOT NULL,
    "scheduleId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "scheduledAt" DATETIME NOT NULL,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "failedAt" DATETIME,
    "errorMessage" TEXT,
    "allowRepeat" BOOLEAN NOT NULL DEFAULT false,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "holdReason" TEXT,
    "holdAt" DATETIME,
    "holdActorId" TEXT,
    "messageId" TEXT,
    "messageName" TEXT,
    "messageBody" TEXT NOT NULL,
    "messageLanguage" TEXT,
    "mediaId" TEXT,
    "mediaPath" TEXT,
    CONSTRAINT "CampaignExecution_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CampaignExecution_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "CampaignSchedule" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

INSERT INTO "new_CampaignExecution" (
    "id","campaignId","scheduleId","status","scheduledAt","startedAt","completedAt",
    "failedAt","errorMessage","allowRepeat","attemptCount","createdAt","updatedAt",
    "holdReason","holdAt","holdActorId","messageId","messageName","messageBody",
    "messageLanguage","mediaId","mediaPath"
)
SELECT
    "id","campaignId","scheduleId","status","scheduledAt","startedAt","completedAt",
    "failedAt","errorMessage","allowRepeat","attemptCount","createdAt","updatedAt",
    "holdReason","holdAt","holdActorId","messageId","messageName","messageBody",
    "messageLanguage","mediaId","mediaPath"
FROM "CampaignExecution";

-- Pre-drop verification is performed by the operator/runner:
--   SELECT COUNT(*) FROM CampaignExecution;
--   SELECT COUNT(*) FROM new_CampaignExecution;
--   aggregate checksums must match before this point. If they do not, ROLLBACK.

DROP TABLE "CampaignExecution";
ALTER TABLE "new_CampaignExecution" RENAME TO "CampaignExecution";

CREATE INDEX "CampaignExecution_campaignId_idx" ON "CampaignExecution"("campaignId");
CREATE INDEX "CampaignExecution_scheduleId_idx" ON "CampaignExecution"("scheduleId");
CREATE INDEX "CampaignExecution_status_idx" ON "CampaignExecution"("status");
CREATE INDEX "CampaignExecution_scheduledAt_idx" ON "CampaignExecution"("scheduledAt");

COMMIT;

PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;