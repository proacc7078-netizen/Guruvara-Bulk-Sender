# PHASE 10B.2C — Controlled Consolidation (Batch 1–5)

## Scope
- Authoritative repo: `japa-message-cms-recovery-final` (recovery-final). Canonical `japa-message-cms` was reference-only.
- Strict read-only constraints respected: no Prisma schema/migration edits, no DB access/modify, no secrets, no infra changes, no production server/live WhatsApp, no commit/push/merge/deploy, no dependency installs.

## Files modified (this phase)
1. `apps/server/src/utils/recipientStateMachine.ts` — Batch 1: `IN_FLIGHT_RECIPIENT_STATUSES` `['PENDING','SENDING','RUNNING']` → `['SENDING','RUNNING']`; `isSendable()` now rejects UNCERTAIN/EXPIRED/ALREADY_DELIVERED; `SENDABLE=[PENDING,FAILED]`. Late-success reconciliation preserved.
2. `apps/server/src/services/publicMedia.service.ts` — Batch 4: added `buildPublicMediaUrlStrict` + `isNonPublicMediaHost` + IP/host helpers (fail-closed SSRF builder). Original `buildPublicMediaUrl` and `verifyPublicMediaToken` preserved.
3. `vitest.config.ts` (root) — Batch 3/fix: unified include `['tests/**/*.test.ts','apps/server/src/**/*.test.ts']`, `isolate:true`, `fileParallelism:false`, `hookTimeout:60000`, `testTimeout:60000`.
4. `tests/crashRecovery.test.ts` — new (9 tests), adapted: injected `PrismaClient`, `recoverStaleInFlight`, current error messages, `consentStatus: 'GRANTED'`.
5. `tests/rerunFailed.test.ts` — new (5 tests), adapted: FAILED-only inclusion, PENDING new recipients, snapshot preservation.
6. `tests/mockCampaignWorker.test.ts` — new (11 tests), adapted: `expectBlockedNoSend` helper; 5xx transport failure → AMBIGUOUS without auto-retry.
7. `apps/server/src/services/__tests__/publicMediaUrl.test.ts` — new (9 tests) covering public/rejected destinations.

## Files reviewed, no changes
- `executionDelivery.service.ts` (999 lines) — atomic claim, in-flight registration, delivery gate (consent/suppression/duplicate/hold/provider), restore-guard pre/post, global STOP, cooldown/circuit, UNCERTAIN/AMBIGUOUS settlement, late-success reconciliation, `abortClaimedSend`: no demonstrable defect.
- `restoreGuard.service.ts` — preserved as-is (real in-flight tracking, startup reconciliation). Did NOT copy secondary's `activeWriters=0` reset or `waitForDrain=()=>0` fallback.
- `executionDelivery.service.ts` live media URL path — unchanged (see media decision below).

## Test results
- Full unified suite: `npx vitest run` → 30 test files, 391 tests, all passed, 462.67s.
- New adapted files: crashRecovery 9/9, rerunFailed 5/5, mockCampaignWorker 11/11.
- New publicMedia: 9/9.
- Typecheck of canonical remained `TSC_OK`; recovery-final typecheck not re-run this pass (no source type changes beyond additive helpers).

## Media URL decision (Batch 4)
- Recovery-final `OpenWAWhatsAppAdapter.ts` already enforces SSRF guard (`isUnsafeHostname`/`isNonPublicMediaHostname`) with adapter-side rejection (`openwaMediaUrl.test.ts`).
- Added `buildPublicMediaUrlStrict` + `isNonPublicMediaHost` as exported, additive fail-closed builders for OpenWA-facing URLs; preserved `buildPublicMediaUrl`.
- Did NOT switch the live delivery path (`executionDelivery.service.ts` still uses `buildPublicMediaUrl`). Reason: adapter guard already covers SSRF; strict's https-in-production + private-host rejection could silently drop media in unverified `MEDIA_PUBLIC_BASE_URL` topologies (silent text-only send vs adapter's loud rejection). Switch is recommended only after confirming the media base is public/https in the target environment; exact change: import `buildPublicMediaUrlStrict` and replace the `buildPublicMediaUrl(...)` call at the `url:` site in `executionDelivery.service.ts`.

## Preserved safety mechanisms
- `sendExecutionRecipient`: DUPLICATE_DELIVERY/CLAIM_CONFLICT → blocked outcome (no throw); AMBIGUOUS/UNCERTAIN → throw `'Recipient outcome is ambiguous; manual reconciliation required before sending.'`; 5xx/transport → `settleAmbiguousOutcome` (TRANSPORT_AMBIGUOUS, `WHATSAPP_SEND_FAILED`); 429/409 → PENDING + `nextAttemptAt`.
- Delivery gate requires `recipient.consentStatus === 'GRANTED'`.
- 5xx → AMBIGUOUS, no auto-retry within a single `sendExecutionRecipient` call.
- `runFailed`/rerun filters FAILED only (UNCERTAIN/EXPIRED excluded).
- `CampaignProtectionService.checkSessionBeforeBatch` uses adapter `verifyConnection()` (default mock returns verified:true; secondary tests must set unverified mock to exercise pause).
- Restore guard: real in-flight tracking + startup reconciliation preserved; no `activeWriters=0` reset / `waitForDrain=()=>0` fallback imported.

## Untouched (confirmed)
- Prisma schema/migrations; both protected DBs (`prisma/data/japa.db` 401,408 bytes; `japa-before-phase1-20261210-221225.db` 364,544 bytes) untouched, no `-journal`/`-wal` sidecars.
- Secrets (`nama-shankaraya-cms.pem`, `whatsapp crendetials.txt`) not exposed/rotated/deleted.
- Infra/production server/live WhatsApp not touched.
- Git: no commit/push/merge/deploy; no `git add -A`.

## Remaining risks
- Live EC2/production infra, OpenWA runtime, nginx/TLS/firewall/ports/logs, production health NOT VERIFIED.
- Live DB integrity, migration replay, restore/rollback, backup verification not performed.
- Recovery-final schema issue: `20260919000000_execution_foundation/migration.sql:5` `"scheduleId" TEXT UNIQUE` vs schema `scheduleId String?` + `@@index([scheduleId])`; no later migration drops constraint.
- Recovery-final `campaignExecution.util.ts` `markExecutionRunning` still `PAUSED -> RUNNING` only (canonical supports `PENDING -> RUNNING`/`PAUSED -> RUNNING`); `executionQueueWorker` selects only `RUNNING` parent — P1 follow-up.
- Correction (10B.3I): that P1 follow-up is remediated. `markExecutionRunning` now handles `PENDING -> RUNNING` (and `PAUSED -> RUNNING`); the worker selects due `RUNNING`+`PENDING` parents and calls `ensureExecutionRunning` before claim/send. See `PHASE_10B_3_P1_REMEDIATION.md` section 9 and `pendingExecutionLifecycle.integration.test.ts` (7/7).
- Recovery-final routes missing roles on create/rerun/cancel; `allowRepeatExecution` not mounted — P1 follow-up.
- Correction (10B.3I): those routes now have `requireRole` guards and `allowRepeatExecution` is mounted; see `PHASE_10B_3_P1_REMEDIATION.md` section 4 and the non-mutation harness (23/23).
- RAR content not inspected (no `7z`/`unrar`/`rar`).
- Secret ownership/production status and WhatsApp credential status unknown.
- Push status of canonical/recovery branches not verified.
- `apps/server/vitest.config.ts` (legacy `include: ['src/**/*.test.ts']`) still present alongside new root unified config; true single-config unification not finalized.
- `buildPublicMediaUrl` still used in live delivery path (see media decision).
- Canonical `tests/rerunFailed.test.ts`/`crashRecovery.test.ts` stale duplicates under `audit-deliverables-extracted/` and `apps/server/dist` still present but excluded from active suite.

## Stop for review
Per phase instructions, stopping here for review before any further consolidation.