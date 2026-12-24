# Phase 8 — Operational Readiness: Preparation Audit (Read-Only)

**Audited codebase:** `japa-message-cms-recovery-final/apps/server/src/` (recovery-final copy; active test file lives here).  
**Baseline accepted:** 218 tests passing, 22 test files, TypeScript build passing.  
**Method:** Code inspection only. No source, schema, migration, database, or live-provider access. Nothing modified.

---

## 1. Current implementation and exact file paths

### 1a. Provider authentication recovery (Area 1)

| Artifact | Path | Key lines |
|---|---|---|
| `providerAuthFailed` column | `prisma/schema.prisma` | 297 |
| `ProviderState` model | `prisma/schema.prisma` | 275-301 |
| `resetProviderState()` (definition) | `services/cooldown.service.ts` | 74-90 |
| `setProviderCooldown` | `services/cooldown.service.ts` | 92-121 |
| `updateProviderCircuitBreaker` (sets `providerAuthFailed` on 401/403) | `services/cooldown.service.ts` | 123-242 |
| `claimRecoveryProbe` (blocks when `providerAuthFailed`) | `services/cooldown.service.ts` | 285-406 |
| `checkProviderEligibility` (returns `provider-auth-failed`) | `services/cooldown.service.ts` | 483-525 |
| `executeRecoveryProbe` (blocks when `providerAuthFailed`) | `services/cooldown.service.ts` | 527-566 |
| `clearProviderAuthBlock` (POST /api/safety/provider-state/clear-auth-block) | `controllers/safety.controller.ts` | 300-327 |
| `getProviderState` (GET /api/safety/provider-state) | `controllers/safety.controller.ts` | 269-297 |
| `providerAuthFailed` set on latch failure | `services/executionDelivery.service.ts` | 269-275, 416-421 |
| `providerAuthFailed` final pre-send recheck | `services/executionDelivery.service.ts` | 717-723, 730-755 |
| `providerAuthFailed` read in worker | `services/executionQueueWorker.ts` | 131-134 |
| `resetProviderState()` call sites | tests only: `tests/safety/test-phase-c-safety.mts:183`, `tests/safety/test-tier-b-safety.mts:102`, `services/__tests__/phase7b-*.test.ts` | — |
| `resetWhatsAppAdapter()` (adapter cache, not DB state) | `services/whatsapp/provider.ts:101`, `services/whatsapp/whatsappProvider.ts:112` | — |

**How `providerAuthFailed` is set and persisted:**
- Set to `true` by `updateProviderCircuitBreaker` when HTTP status is 401/403 (`cooldown.service.ts:147-153`) — returns early, does NOT open the circuit breaker.
- Set to `true` by `executionDelivery.service.ts` `abortClaimedSend` (272-273) and `settleUncertainOutcome` (419-420) via `providerState.upsert(... providerAuthFailed: true)` when `latchProviderAuthFailed` is set.
- Persisted in the `ProviderState` singleton row (`id='singleton'`).

**How an ADMIN recovers provider authentication:**
- `POST /api/safety/provider-state/clear-auth-block` (`safety.controller.ts:300`) — `denyUnlessAdmin`, requires `confirm: true`, clears ONLY `providerAuthFailed=false`, audited as `PROVIDER_AUTH_BLOCK_CLEARED`.
- `resetProviderState()` clears everything (cooldown + breaker + auth) but is **not exposed via any production HTTP route** (only called in tests).

**Credentials/session verification before clearing the latch:**
- NONE. `clearProviderAuthBlock` does **not** call `adapter.verifyConnection()` before clearing. `verifyConnection()` exists on the adapters (`OpenWAWhatsAppAdapter.verifyConnection`, `types.ts:105`) and is used by `getStatus`, `executeRecoveryProbe`, `CampaignProtectionService.checkSessionBeforeStart`, but **not** by the auth-block clear path.

**Recovery attempts/outcomes audited:**
- `PROVIDER_AUTH_BLOCK_CLEARED` audited on clear (`safety.controller.ts:315`).
- `PROVIDER_AUTH_BLOCKED` audited when a 401/403 aborts a send (`executionDelivery.service.ts:826`).
- Circuit-breaker events audited in `cooldown.service.ts` (PROVIDER_CIRCUIT_OPENED/HALF_OPEN/CLOSED/REOPENED).
- `resetProviderState()` itself is **not audited**. `providerAuthFailed` being *set* by `executionDelivery.service.ts` settle paths is **not audited** (only the abort path audits).

**Routes/services that could clear the latch without proper authorization:**
- `resetProviderState()` has **no authorization check inside** (relies entirely on caller). Not exposed via HTTP today, but any future internal caller would bypass route-level auth and clear cooldown+breaker+auth indiscriminately.
- `clearProviderAuthBlock` is ADMIN-guarded (safe from a routing perspective) but clears without credential verification.

### 1b. Provider health visibility (Area 2)

| Artifact | Path | Exposes |
|---|---|---|
| `GET /api/dashboard` | `controllers/dashboard.controller.ts` | 12-312 | Campaign counts, execution progress, delivery funnel, expired schedules. **No provider health at all.** |
| `GET /api/settings` | `controllers/settings.controller.ts` | 70-220 | provider configured/connectionStatus/verification/phoneInfo, worker/scheduler state, backup status. **No cooldown/breaker/probe-owner/epoch/auth-latch.** |
| `GET /api/whatsapp/status` | `controllers/whatsapp.controller.ts` | 160-249 | configured, provider, status, verification (verified/reason/message/httpStatus/phoneNumber), config summary. ADMIN only. |
| `GET /api/safety/provider-state` | `controllers/safety.controller.ts` | 269-297 | `providerAuthFailed`, cooldown remainingMs, circuitBreaker (state, consecutiveFailures, openedAt, recoveryProbeAt), eligibility. **Missing probeOwner and probeEpoch.** |

### 1c. Campaign operations (Area 3)

| Artifact | Path | Key lines |
|---|---|---|
| pause/resume/rerun-failed/send (campaign-scoped) | `controllers/campaignExecution.controller.ts` | 215-389, 460-572 |
| pause/stop/resume/allow-repeat (execution-scoped) | `controllers/campaignSafety.controller.ts` | 27-106 |
| schedule CRUD | `controllers/campaignSchedule.controller.ts` | 70-238 |
| finalize (READY transition) | `controllers/campaignFinalize.controller.ts` | 60-115 |
| execution state machine | `utils/campaignExecution.util.ts` | 40-433 |
| same-day IST deadline | `utils/istDeadline.util.ts` | 20-63 |
| delivery gate | `services/deliveryGate.service.ts` | 46-206 |
| send path | `services/executionDelivery.service.ts` | 608-997 |
| queue worker | `services/executionQueueWorker.ts` | 120-628 |
| session protection (pause on error, resume with health check) | `services/campaignProtection.service.ts` | 89-207 |

**Pause:** `markExecutionPaused` (RUNNING→PAUSED), atomic, audited `EXECUTION_PAUSE`/`EXECUTION_PAUSED`. Worker excludes PAUSED executions (`executionQueueWorker.ts:185-187`).

**Resume:** Controllers call `markExecutionRunning` (PAUSED→RUNNING) directly **without** a session-health check. `CampaignProtectionService.resumeExecution` *does* check `checkSessionBeforeStart` (`campaignProtection.service.ts:186`) but the controllers do not invoke it.

**Rerun-failed:** `createRerunFailedExecution` — only latest-outcome `FAILED` recipients; excludes SENT/DELIVERED/READ/UNCERTAIN/EXPIRED/PENDING/SENDING; deadline-checked; duplicate-PENDING-protection inside transaction; audited `EXECUTION_RERUN_FAILED`.

**Manual send:** `sendExecutionRecipient` passes through `evaluateDeliveryGate`; blocks AMBIGUOUS/UNCERTAIN (`deliveryGate.service.ts:129-135`); audited `EXECUTION_RECIPIENT_SEND`.

**Uncertain/ambiguous:** `deliveryGate` returns code `AMBIGUOUS` and throws (transaction rolls back, recipient unchanged). `recoverStaleInFlight` marks stale RUNNING/SENDING as UNCERTAIN (never PENDING — no double-send). `resolveAmbiguous` (safety.controller.ts:127) — ADMIN, decision DELIVERED/FAILED + note required, audited `AMBIGUOUS_RESOLVED`, retains in-flight claim.

**Same-day IST deadline:** `getExecutionDeadline` anchored to `startedAt` (or `scheduledAt`); `isExecutionDeadlinePassed` inclusive at 23:59:59.999 IST. Preserved across pause/resume (`markExecutionRunning` keeps `startedAt`). Worker skips expired batches without finalizing — **no automatic carryover**. `createRerunFailedExecution` and `createExecutionSnapshot` enforce the deadline (`allowExpiredSchedule` opt-out only for legacy cancel/reset path).

### 1d. Backup and restore operations (Area 4)

| Artifact | Path | Key lines |
|---|---|---|
| Backup service | `services/backup/backup.service.ts` | 231-1276 |
| Backup validation | `services/backup/backup.validation.ts` | 91-235 |
| Restore guard | `services/backup/restoreGuard.service.ts` | 1-388 |
| Restore guard middleware | `middleware/restoreGuard.middleware.ts` | 47-91 |
| Backups controller | `controllers/backups.controller.ts` | 24-169 |
| Backups routes | `routes/backups.routes.ts` | 1-32 (ADMIN only) |
| Backup scheduler | `services/backup/backup.scheduler.ts` | 95-308 |
| Activity backup | `services/backup/backup.activity.ts` | 18-108 |
| Backup paths | `services/backup/backup.paths.ts` | 20-79 |

**Create:** `VACUUM INTO` SQLite snapshot + media copy + tar.gz + manifest + `.sha256` + `.manifest.json` sidecar; manifest scanned for secrets/absolute paths (`backup.validation.ts:214`); published by rename; audited `BACKUP_CREATED`; retention applied after.

**Restore admission:** `confirm:true` + `confirmBackupId` match required; `PENDING_RESTORE_DETECTED` → 409; backup verified first; `PRE_RESTORE` safety backup of current DB+media; `beginRestore` flips guard; `pauseWriters` (worker+scheduler stop); `waitForDrain` (activeWriters===0 && inFlight===0, timeout aborts **before** any journal/swap); `enterRestoringPhase`; `applyRestore` (media first, DB atomic rename last, checksum verified after swap); `releaseRestore`; spool replay.

**Rollback:** `attemptRollback` restores media from journal, removes added media, restores DB from pre-restore snapshot; post-rollback `SELECT 1` verification. If rollback incomplete → `latchBlockedRestore` (BLOCKED, no release, manual filesystem recovery: marker removal + restart). **No HTTP "clear blocked restore" endpoint** exists (`restoreGuard.service.ts:159` `clearBlockedRestore` is not exposed).

**Request draining:** `restoreGuard.middleware.ts` tracks every admitted writer (GET and POST alike, Correction B), exempts `GET /api/health` and the restore initiator route (Correction A), webhooks admitted for signature-verify+spool+503 (Correction C). 503 while restore active.

**Visibility:** `GET /api/settings` exposes `pendingRestore`, `lock.operation`, `operationInProgress`. No restore progress endpoint.

### 1e. Audit and observability (Area 5)

| Artifact | Path |
|---|---|
| Audit service | `services/audit.service.ts` | 37-61 |
| Audit controller | `controllers/audit.controller.ts` | 32-64 |
| Audit routes | `routes/audit.routes.ts` | 9-14 (ADMIN only) |

`recordAudit(action, req, metadata, prismaClient)` writes to `auditLog` (actorUserId from session, ipAddress, sanitized metadata). `recordAuditSafe` is fire-and-forget.

Audited actions observed: `GLOBAL_STOP_ACTIVATED/CLEARED`, `AMBIGUOUS_RESOLVED`, `RECIPIENT_SUPPRESSED`, `PROVIDER_AUTH_BLOCK_CLEARED`, `EXECUTION_HOLD_CLEARED`, `CAMPAIGN_PAUSED_SESSION_ERROR/MANUAL`, `CAMPAIGN_RESUMED`, `EXECUTION_CREATE/RERUN/PAUSE/RESUME/RERUN_FAILED/CANCEL`, `EXECUTION_RECIPIENT_SEND`, `CAMPAIGN_SCHEDULE_CREATE/UPDATE/CANCEL`, `CAMPAIGN_FINALIZE`, `PROVIDER_CIRCUIT_OPENED/HALF_OPEN/CLOSED/REOPENED`, `PROVIDER_AUTH_BLOCKED`, `LATE_SUCCESS_RECONCILED`, `EXECUTION_HOLD_APPLIED`, `WHATSAPP_TEST_SEND/BLOCKED`, `SETTINGS_VERIFY_CONNECTION`, `AUTHORIZATION_DENIED`, `BACKUP_CREATED/VERIFIED/RESTORE_STARTED/RESTORE_COMPLETED/RESTORE_FAILED/DELETED/RETENTION_CLEANUP`.

### 1f. Security and permissions (Area 6)

| Artifact | Path |
|---|---|
| Role catalog | `utils/roles.util.ts` | 21-41 |
| Role middleware | `middleware/auth.middleware.ts` | 42-101 |
| Campaigns routes | `routes/campaigns.routes.ts` | 26-57 |
| Safety routes | `routes/safety.routes.ts` | 19-40 |
| WhatsApp routes | `routes/whatsapp.routes.ts` | 10-11 |
| Backups settings audit routes | `routes/backups.routes.ts`, `routes/settings.routes.ts`, `routes/audit.routes.ts` | — |

Roles: `ADMIN` (full) / `PRO` (operational). `denyUnlessAdmin` for destructive/admin actions; `requireRole(ADMIN, PRO)` for operational campaign actions; `requireAuth` only for read surfaces.

---

## 2. What is already safe and complete

1. **Provider auth latch exists and is enforced.** `providerAuthFailed` is set on 401/403, blocks `checkProviderEligibility`/`claimRecoveryProbe`/`executeRecoveryProbe`, and is rechecked immediately before every provider send (`executionDelivery.service.ts:717-723`). Sends cannot proceed while the latch is set.
2. **`clearProviderAuthBlock` is ADMIN-guarded, confirm-required, and audited.** An authorized admin can clear the auth latch via a dedicated route.
3. **Circuit breaker + cooldown + recovery probe with probe ownership/epoch** are fully implemented and concurrency-safe (optimistic `updateMany` with epoch checks) in `cooldown.service.ts`.
4. **Global STOP** is fail-closed, in-flight-aware, with `STOPPING→STOPPED` only when no request is in flight (`globalStop.service.ts`).
5. **Pause/resume/rerun-failed/manual-send** respect execution state machine, duplicate protection, AMBIGUOUS/UNCERTAIN blocking, and the same-day IST deadline with no automatic carryover.
6. **Backup/restore** uses `VACUUM INTO` (consistent snapshot), manifest validation, secret/path scanning, pre-restore safety backup, drain-before-swap with timeout abort, atomic DB rename + checksum verify, rollback on failure, and latched BLOCKED state on incomplete rollback.
7. **All admin/destructive routes** (backups, settings, audit, clear-auth-block, clear-global-stop, resolve-ambiguous) use `denyUnlessAdmin` or `requireRole(ADMIN, ...)`.
8. **No credentials are logged or returned** (audit sanitization, adapter redaction, masked OpenWA session id).

---

## 3. Gaps and risks, classified P0/P1/P2

### P0 — Critical (safety / security / operator recovery)

| # | Area | Finding | Evidence |
|---|---|---|---|
| P0-1 | 1 | `clearProviderAuthBlock` clears `providerAuthFailed` **without verifying credentials/session validity first**. An admin can clear the latch while credentials are still invalid; the next send simply fails and re-sets the latch. No "verify-then-clear" flow exists. | `controllers/safety.controller.ts:300-327` — clears `providerAuthFailed: false` at line 313, no call to `adapter.verifyConnection()`. `verifyConnection` exists at `services/whatsapp/OpenWAWhatsAppAdapter.ts:123` and `types.ts:105` but is unused here. |
| P0-2 | 1 | `resetProviderState()` clears **cooldown + circuit breaker + auth latch indiscriminately** with **no authorization check inside the function**. Not exposed via HTTP today, but any future internal caller bypasses route-level auth and can disable the circuit breaker/cooldown safety net. | `services/cooldown.service.ts:74-90` — no actor/role parameter, no audit, clears 9 columns at once. |
| P0-3 | 3/6 | `campaignSafety.controller.ts` pause/stop/resume/resolveAmbiguous routes are mounted under `router.use(requireAuth)` **only** — no `denyUnlessAdmin`/`requireRole` inside the handlers (unlike `clearProviderAuthBlock`, `activateGlobalStop`, etc.). A PRO (or any authenticated user) can stop an execution or resolve an ambiguous delivery via these routes. | `controllers/campaignSafety.controller.ts:27-82` — `pauseExecution`, `stopExecution`, `resumeExecution`, `resolveAmbiguous` never call `denyUnlessAdmin`. Route guard is `requireAuth` only (`routes/safety.routes.ts:19`). |
| P0-4 | 3 | Resume (both controller variants) transitions PAUSED→RUNNING **without a session-health check**. `CampaignProtectionService.resumeExecution` checks `checkSessionBeforeStart` but the controllers call `markExecutionRunning` directly, so an operator can resume against a dead/invalid WhatsApp session. | `controllers/campaignExecution.controller.ts:299`, `controllers/campaignSafety.controller.ts:76` — `markExecutionRunning` only. `services/campaignProtection.service.ts:186` performs the health check but is unused by controllers. |

### P1 — Important (operational readiness / visibility)

| # | Area | Finding | Evidence |
|---|---|---|---|
| P1-1 | 2 | Dashboard exposes **no provider health** (no auth-failure, breaker, cooldown, or probe state). Operators cannot see from the dashboard why sends are blocked. | `controllers/dashboard.controller.ts:12-312` — no provider-state fields in the response. |
| P1-2 | 2 | `GET /api/safety/provider-state` does not expose `breakerProbeOwner` or `breakerProbeEpoch` (recovery probe ownership and epoch). | `controllers/safety.controller.ts:279-286` — circuitBreaker object omits `probeOwner`/`probeEpoch`. |
| P1-3 | 1 | No combined "verify connection then clear auth block" flow. Verification (`GET /api/whatsapp/status`, `verifyConnection`) and clearing (`POST /api/safety/provider-state/clear-auth-block`) are separate, unauthenticated-to-each-other actions. | `controllers/whatsapp.controller.ts:160`, `controllers/safety.controller.ts:300`. |
| P1-4 | 4 | No HTTP endpoint to clear a **BLOCKED** restore latch. `clearBlockedRestore()` exists but is not exposed; recovery requires manual filesystem recovery (marker removal + restart). | `services/backup/restoreGuard.service.ts:159` — not exported to any controller/route. Comment at line 37: "There is deliberately no admin 'clear' endpoint in this phase." |
| P1-5 | 5 | `providerAuthFailed` being **set** by `executionDelivery.service.ts` (`abortClaimedSend`/`settleUncertainOutcome`) is **not audited**. Only the clear (`PROVIDER_AUTH_BLOCK_CLEARED`) and the abort-path 401/403 (`PROVIDER_AUTH_BLOCKED`) are audited. | `services/executionDelivery.service.ts:269-275, 416-421` — no `recordAudit` alongside the `providerAuthFailed: true` upsert. |
| P1-6 | 5 | `resetProviderState()` is not audited (and not exposed via HTTP). | `services/cooldown.service.ts:74-90` — no `recordAudit` call. |

### P2 — Nice to have (polish / consistency)

| # | Area | Finding | Evidence |
|---|---|---|---|
| P2-1 | 2 | `GET /api/settings` exposes provider connection but not cooldown/breaker/auth-latch state. | `controllers/settings.controller.ts:160-178`. |
| P2-2 | 3 | No single "why did this execution stop?" endpoint aggregating `holdReason`, the last delivery-gate block code, and provider state. Operators must piece together hold reason + delivery errors + provider state. | `controllers/campaignSafety.controller.ts:329-354` (`listExecutionHolds`) is separate from provider-state and delivery-gate outputs. |
| P2-3 | 5 | Inconsistent audit mechanism: `campaignProtection.service.ts` uses raw `prisma.auditLog.create` while controllers use `recordAudit`/`recordAuditSafe`. | `services/campaignProtection.service.ts:127-138` vs `services/audit.service.ts:37-54`. |
| P2-4 | 4 | No restore progress endpoint (only lock/pendingRestore snapshot via settings). | `controllers/backups.controller.ts` has no progress route. |

---

## 4. Specific evidence for every finding

Evidence is cited by `file_path:line` above. Key representative citations:

- **Latch set on 401/403:** `services/cooldown.service.ts:147-153` (`if (httpStatus === 401 || httpStatus === 403) { ... data: { providerAuthFailed: true } }`).
- **Latch blocks eligibility:** `services/cooldown.service.ts:491-493` (`if (row.providerAuthFailed) return { eligible: false, reason: 'provider-auth-failed' }`).
- **Latch blocks probe:** `services/cooldown.service.ts:301-303` (`if (authRow?.providerAuthFailed) return { claimed: false, reason: 'provider-auth-failed' }`).
- **Clear without verification:** `controllers/safety.controller.ts:311-314` (`data: { providerAuthFailed: false }` with no `verifyConnection` call).
- **resetProviderState clears everything:** `services/cooldown.service.ts:75-88` (clears cooldown, breaker, owner, epoch, and `providerAuthFailed: false` in one update).
- **resetProviderState only in tests:** grep across `japa-message-cms-recovery-final` — 5 matches, all under `tests/` or `services/__tests__/`; zero in `controllers/` or `routes/`.
- **Safety routes lack role guard:** `routes/safety.routes.ts:19` (`router.use(requireAuth)`) and `controllers/campaignSafety.controller.ts` handlers never call `denyUnlessAdmin`, whereas `clearProviderAuthBlock` (same file:300) does.
- **Resume without health check:** `controllers/campaignSafety.controller.ts:76` (`markExecutionRunning`) vs `services/campaignProtection.service.ts:186` (`checkSessionBeforeStart` unused by controllers).
- **Dashboard lacks provider state:** `controllers/dashboard.controller.ts` response object at lines 271-308 contains no provider fields.
- **Probe owner/epoch omitted:** `controllers/safety.controller.ts:279-286` circuitBreaker object.
- **Restore BLOCKED has no clear endpoint:** `services/backup/restoreGuard.service.ts:159` `clearBlockedRestore` not imported by any controller.

---

## 5. Recommended corrections (do not implement)

**P0-1:** Add a verify-then-clear flow: `POST /api/safety/provider-state/clear-auth-block` should call `adapter.verifyConnection()` (via `whatsappProviderRegistry.getAdapter()`) and only clear `providerAuthFailed` when verification succeeds (`verified === true`). If verification fails, return 409 with the provider reason and do not clear the latch. Audit the attempt (success or failure) including the verification outcome. Keep `denyUnlessAdmin` + `confirm:true`.

**P0-2:** Add an internal authorization boundary to `resetProviderState()` (require an actor user ID and confirm it is ADMIN, or restrict it to a single audited administrative service), and audit every invocation. Do not expose it via HTTP unless wrapped in the same verify-then-clear + ADMIN + confirm + audit controls as `clearProviderAuthBlock`. Prefer clearing only the auth latch (`clearProviderAuthBlock`) over the indiscriminate full reset.

**P0-3:** Add `denyUnlessAdmin` (or explicit `requireRole(ROLE.ADMIN)`) to the mutation handlers in `controllers/campaignSafety.controller.ts` (`stopExecution`, `resolveAmbiguous`; consider `pauseExecution`/`resumeExecution` per policy), matching the pattern used by `clearProviderAuthBlock` and `activateGlobalStop`. Keep `requireAuth` at the router for read endpoints.

**P0-4:** Route resume through `CampaignProtectionService.resumeExecution` (which checks `checkSessionBeforeStart`) instead of calling `markExecutionRunning` directly, so a paused execution is not resumed against an unhealthy WhatsApp session. Alternatively, add a session-health precondition inside the resume controllers before `markExecutionRunning`.

**P1-1:** Extend `GET /api/dashboard` (or add a provider-health section) to include `providerAuthFailed`, cooldown remaining, circuit-breaker state, and eligibility so operators can see why sends are blocked from the dashboard.

**P1-2:** Include `breakerProbeOwner` and `breakerProbeEpoch` in the `GET /api/safety/provider-state` circuitBreaker payload.

**P1-3:** Coordinate verification and clearing: expose a verified connection check on the same safety endpoint used to clear the auth block (see P0-1), so verification and clearing are one atomic operator decision.

**P1-4:** Expose an ADMIN-only `POST /api/safety/restore/clear-blocked` (or equivalent) that calls `clearBlockedRestore()` only after the operator has confirmed manual marker removal (documented precondition), with audit. Provide operator instructions for the BLOCKED recovery path.

**P1-5:** Audit `providerAuthFailed` being set: add `recordAudit('PROVIDER_AUTH_BLOCK_SET', ...)` in `executionDelivery.service.ts` alongside the `providerAuthFailed: true` upserts (lines 272-273, 419-420), including `httpStatus`, `executionId`, `recipientId`.

**P1-6:** Audit invocations of `resetProviderState()` if retained (see P0-2).

**P2-1:** Surface cooldown/breaker/auth-latch state in `GET /api/settings` whatsapp section.

**P2-2:** Add `GET /api/safety/execution/:executionId/stop-reason` aggregating `holdReason`, last gate block code, recipient uncertain/ambiguous counts, and provider-state eligibility.

**P2-3:** Unify audit writes in `campaignProtection.service.ts` to use `recordAudit`/`recordAuditSafe` (consistent actor IP and sanitization).

**P2-4:** Add a restore progress/status endpoint (stage, startedAt, safetyBackupId).

---

## 6. Tests needed for each correction

| Correction | Tests needed |
|---|---|
| P0-1 verify-then-clear | Unit: `clearProviderAuthBlock` returns 409 and does not clear when `verifyConnection()` returns `verified:false` (mock adapter). Unit: clears `providerAuthFailed` and audits `PROVIDER_AUTH_BLOCK_CLEARED` when `verified:true`. Integration: route returns 403 for non-ADMIN, 400 when `confirm` missing/false. |
| P0-2 resetProviderState authorization | Unit: `resetProviderState` requires ADMIN actor / rejects unauthorized actor. Unit: invocation audited (`RESET_PROVIDER_STATE`). Assert no production route calls it (grep-based test or route-coverage assertion). |
| P0-3 safety route role guards | Integration: POST `/api/safety/ambiguous/.../resolve` and `/api/safety/global-stop` return 403 for PRO session, 200 for ADMIN. Assert `pause`/`resume`/`stop`/`resolveAmbiguous` enforce ADMIN per policy. |
| P0-4 resume health check | Unit/integration: `resumeExecution` returns error and does not transition to RUNNING when `checkSessionBeforeStart` returns unhealthy. Assert healthy session resumes successfully and audits `CAMPAIGN_RESUMED`. |
| P1-1 dashboard provider health | Unit: dashboard response includes `providerAuthFailed`, cooldown remainingMs, breaker state, eligibility (mock Prisma). |
| P1-2 probe owner/epoch visibility | Unit: `GET /api/safety/provider-state` response includes `breakerProbeOwner` and `breakerProbeEpoch`. |
| P1-4 clear blocked restore | Integration: new clear-blocked route returns 403 for non-ADMIN, clears BLOCKED when marker removed, audited. Documented operator precondition test (marker present → clear refuses until marker removed). |
| P1-5 providerAuthFailed set audited | Unit: `executionDelivery.service.ts` abort/uncertain paths that set `providerAuthFailed:true` emit `recordAudit('PROVIDER_AUTH_BLOCK_SET', ...)`. |
| P1-6 resetProviderState audited | Unit: `resetProviderState` emits audit record (if retained). |
| P2-2 stop-reason endpoint | Unit: aggregates `holdReason`, gate block code, uncertain/ambiguous counts, eligibility. |

---

## 7. Is any schema change genuinely necessary?

**No.** No schema change is required to implement any recommended correction. Every field needed already exists:

- `ProviderState.providerAuthFailed` (Boolean, `schema.prisma:297`) — supports the auth latch and verify-then-clear.
- `ProviderState.breakerState / breakerConsecutiveFailures / breakerOpenedAt / breakerRecoveryProbeAt / breakerProbeOwner / breakerProbeEpoch` (`schema.prisma:285-292`) — supports circuit breaker, cooldown, probe ownership/epoch; no new columns needed for visibility (P1-2 is a response-shape change only).
- `ProviderState.cooldownReason / cooldownExpiresAt / cooldownRetryAfterSeconds` (`schema.prisma:280-282`) — supports cooldown visibility.
- `CampaignExecution.holdReason / holdAt / holdActorId` — supports execution holds and stop-reason aggregation (P2-2).
- `CampaignExecutionRecipient.status` (incl. `UNCERTAIN`, `AMBIGUOUS`) and `providerMessageId` / `attemptCount` / `errorCode` / `errorMessage` — supports ambiguous/uncertain handling.
- `CampaignExecution.allowRepeat` — supports repeat authorization.
- `GlobalStop`, `InFlightRequest`, `auditLog`, `recipientSendClaim` — all exist and support restore drain, global stop, and auditing.

All gaps are application-logic / route / visibility issues, not data-model gaps. Adding columns would not close any P0/P1 finding.

---

## Proposed Phase 8 implementation sequence

1. **Week 1 — Provider auth recovery safety (P0-1, P0-2):** Implement verify-then-clear on `clearProviderAuthBlock` (call `verifyConnection`, clear only on success, audit outcome). Add authorization + audit boundary to `resetProviderState()` (or deprecate it in favor of the targeted auth-block clear). Tests per section 6.
2. **Week 1 — Campaign resume + safety route authorization (P0-4, P0-3):** Route resume through `CampaignProtectionService.resumeExecution` (session-health precondition). Add `denyUnlessAdmin` to `stopExecution`/`resolveAmbiguous` (and `pause`/`resume` per policy) in `campaignSafety.controller.ts`. Tests per section 6.
3. **Week 2 — Provider health visibility (P1-1, P1-2, P2-1):** Add provider-state section to dashboard; expose `probeOwner`/`probeEpoch` on `GET /api/safety/provider-state`; surface cooldown/breaker/latch in settings. Tests per section 6.
4. **Week 2 — Restore blocked-recovery path (P1-4):** Expose ADMIN clear-blocked-restore endpoint with documented manual-marker precondition and audit. Tests per section 6.
5. **Week 3 — Audit completeness (P1-5, P1-6, P2-3):** Audit `providerAuthFailed` being set; audit `resetProviderState` invocations; unify `campaignProtection.service.ts` audit writes to `recordAudit`. Tests per section 6.
6. **Week 3 — Operator stop-reason + observability (P2-2, P2-4):** Add execution stop-reason endpoint aggregating hold reason/gate code/provider state; add restore progress endpoint. Tests per section 6.
7. **Ongoing:** Run lint/typecheck + the full 218-test baseline after each step; confirm no regression. No schema changes or migrations required.

---

**No files were modified during this audit.** This report is read-only preparation for Phase 8 implementation.