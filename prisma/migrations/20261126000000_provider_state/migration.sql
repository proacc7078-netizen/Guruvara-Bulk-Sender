-- Phase 9 — Persistent provider cooldown and circuit-breaker state.
-- Adds ProviderState as a singleton row (id = 'singleton') so cooldown and
-- breaker state survives server restarts and is shared across workers.
-- Non-destructive: creates a new table, modifies no existing data.
CREATE TABLE "ProviderState" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
    "provider" TEXT NOT NULL DEFAULT 'openwa',
    "cooldownReason" TEXT,
    "cooldownExpiresAt" DATETIME,
    "cooldownRetryAfterSeconds" INTEGER,
    "breakerState" TEXT NOT NULL DEFAULT 'closed',
    "breakerConsecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "breakerOpenedAt" DATETIME,
    "breakerRecoveryProbeAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Initialize the singleton row
INSERT INTO "ProviderState" ("id", "provider", "breakerState", "breakerConsecutiveFailures")
VALUES ('singleton', 'openwa', 'closed', 0);