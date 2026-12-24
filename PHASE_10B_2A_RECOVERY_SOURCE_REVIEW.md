# PHASE 10B.2A — RECOVERY SOURCE REVIEW

**Status:** READ-ONLY REVIEW AND REPORT — NO REMEDIATION PERFORMED  
**Date:** 2026-12-22  
**Source:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Verdict:** **NOT PRODUCTION READY / NOT RELEASABLE AS-IS**  
**Required output:** This report only

## 0. Executive Summary

- The recovery-final working tree contains the broadest uncommitted recovery changes and the only complete current build, but it is dirty and no commit/tag contains the full functionality. It is not a release candidate until the P1 items below are fixed, reviewed, rebuilt from a clean tree, and tagged.
- **P1-1 — New executions are stuck `PENDING` and never start.** The worker selects only parents in `RUNNING`; `ensureExecutionRunning` attempts `PENDING -> RUNNING` but calls `markExecutionRunning`, which only updates `PAUSED -> RUNNING`. Terminal reconciliation also uses that broken helper. Scheduled campaigns, manual creates/reruns, rerun-failed, and cancel-reset executions can remain `PENDING` with `PENDING` recipients and never send. The webhook path has a separate manual promotion for terminal recipients, but that is not a scheduler entry path.
- **P1-2 — The repeat-authorization route is missing.** `allowRepeatExecution` exists in `campaignSafety.controller.ts` with ADMIN/confirm/audit handling, but it is not imported or mounted in `campaigns.routes.ts`. The web UI calls `/allow-repeat`, so the action fails; `deliveryGate.service.ts` then blocks repeat deliveries unless `allowRepeat` is true. There is no way to authorize a repeat through the intended UI/API path.
- **P1-3 — Authorization gaps around execution creation, rerun, and cancel.** `createExecution` (line 76), `rerunExecution` (line 147), and `cancelExecutionRoute` (line 426) have no role restriction; their routes use only `requireAuth`. `cancelExecutionRoute` can destructively delete the latest execution/recipient rows and create a replacement snapshot when the campaign is `READY`. Once the `PENDING` bug is fixed, `create`/`rerun` would also become unauthenticated-by-role send triggers. Other execution controls have ADMIN/PRO route checks.
- **P1-4 — Migration/schema contradiction on `CampaignExecution.scheduleId`.** Migration `20260919000000_execution_foundation` declares `"scheduleId" TEXT UNIQUE`, while current `schema.prisma` declares `scheduleId String?` with only `@@index([scheduleId])` and comments say it is no longer unique. No later migration drops the unique constraint. A fresh database from the migration chain enforces uniqueness and breaks reruns; `prisma db push` may diverge instead.
- **P2 — OpenWA test send is effectively unavailable.** `sendTest` requires official Meta configuration and uses the official adapter; `/send-test` returns a misleading 409 for an intended OpenWA deployment. `/status` supports OpenWA, but there is no OpenWA test-send path. `settings.controller` also reports a Meta-only `tokenConfigured` flag.
- **P2 — Pause lacks global-stop/restore guards that resume has, and duplicate safety handlers are not consistently mounted.** `campaignExecution.controller.pauseExecution` does not check `isSendingBlocked()` or `isRestoreActive()`, while `resumeExecution` does. `campaignSafety.controller` contains pause/resume/allowRepeat implementations, but only `stopExecution` is imported by the campaigns routes.
- **Release hygiene is a release blocker, not a cosmetic issue.** 0 staged, 40 unstaged (39 modified + 1 deleted), and 94 untracked files; HEAD is `17241a43` and contains none of the recovery work. The current server/web builds were produced from this dirty tree, while the deploy package has a stale schema and a two-file server `dist` that cannot boot. No clean build, typecheck, full test suite, runtime test, fresh migration test, or commit/tag was performed.

Overall: the design contains useful fail-closed components, but the source is not deployable or releasable as-is. Fix P1-1 through P1-4 first, then clean/build/release, and re-review.

## 1. Scope, Method, and Constraints

### 1.1 Reviewed

- `japa-message-cms-recovery-final` working tree: routes, controllers, execution worker, scheduler, execution utility, delivery gate, campaign protection, WhatsApp provider/config/controllers/routes, settings, Prisma schema, migrations, startup wiring, and deployment docs.
- Current compiled server/web output and the deployment package’s incomplete build, schema/migrations, and manifest.
- Git state for recovery-final and the related canonical/patch worktrees.
- `PHASE_10A_PRODUCTION_READINESS_ASSESSMENT.md` and `PHASE_10B_1_SECRET_AND_RELEASE_BASELINE.md` for prior context, secrets, release baseline, and archive inventory.

### 1.2 Constraints Observed

- No source, configuration, documentation, database, or deployment changes were made.
- No database migration, seed, reset, restore, overwrite, integrity check, or DB access was performed.
- No production or campaign services were started.
- No WhatsApp messages were sent.
- No EC2, Docker, nginx, firewall, AWS, or production infrastructure changes were made.
- No commit, push, or deploy was performed.
- No secret values, token values, key bodies, or private-key material were printed, copied, hashed, or exposed.
- The only intended output of this phase is this report.

### 1.3 Protected Databases

Both protected databases were left untouched:

- `japa-message-cms-recovery-final\prisma\data\japa.db` — 401,408 bytes.
- `japa-message-cms-recovery-final\prisma\data\japa-before-phase1-20261210-221225.db` — 364,544 bytes.
- No `-journal` or `-wal` sidecars were observed in `prisma\data`.

### 1.4 Evidence Quality and Limits

This is a static source/artifact assessment. It can establish source/configuration inconsistencies, but it cannot establish live runtime health.

Not verified in this phase:

- Live SQLite schema, constraints, and `CampaignExecution` migration history.
- Fresh `prisma migrate deploy` / `prisma db push` behavior.
- Full build, typecheck, app/server tests, or runtime worker execution.
- The `PENDING -> RUNNING` bug at runtime; the finding is static/structural.
- Live EC2, Docker, OpenWA, nginx, TLS, firewall, ports, logs, and production backup/restore behavior.
- Push status of the recovery branch and remote refs.
- Full content scan of RAR/archives for secrets; only archive listings and filename references were inspected.
- Full line-by-line review of every modified file; focus areas above were verified.
- Secret ownership and whether the PEM or WhatsApp credentials file is production/test/old.

10B.1 contains the full secret and archive table. Its Git counts are stale: it showed 1 deleted/39 modified/58 untracked for recovery-final and 24/21 for canonical. The current verified state is 0 staged/40 unstaged (39 modified + 1 deleted)/94 untracked, total 134 files; canonical is 24 unstaged/32 untracked/0 staged, and openwa-fix is 28 staged/0 unstaged/0 untracked.

## 2. P1 Findings

### P1-1 — `PENDING` executions never enter the queue

**Evidence**

- `apps/server/src/utils/campaignExecution.util.ts:40-47` defines `PENDING -> RUNNING` as a legal transition, but `markExecutionRunning` at lines 245-271 performs only `updateMany({ where: { status: 'PAUSED' }, data: { status: 'RUNNING' } })`. A `PENDING` row matches zero rows, then throws `Cannot transition from PENDING to RUNNING`.
- `apps/server/src/services/executionQueueWorker.ts:176-190` selects `CampaignExecutionRecipient` rows with `status: 'PENDING'` only when the parent `campaignExecution.status: 'RUNNING'`.
- `apps/server/src/services/executionQueueWorker.ts:547-580` says `ensureExecutionRunning` performs `PENDING -> RUNNING` through the shared utility, but calls `markExecutionRunning` at line 575. For a `PENDING` parent, that helper fails and `ensureExecutionRunning` catches it and returns false.
- `apps/server/src/services/executionQueueWorker.ts:514-545` and `588-612` use the same helper for in-flight and terminal reconciliation. A new execution with `PENDING` recipients is not selected by the main query; terminal reconciliation requires all recipients terminal, which is not true immediately after creation.
- `apps/server/src/index.ts:160-170` and `apps/server/src/services/campaignScheduler.service.ts:222-231` create `PENDING` snapshots and hand them to `worker.processCycle()`, but the worker still filters on parent `RUNNING`.
- `apps/server/src/services/whatsappWebhook.service.ts:384-392` has a separate manual path that updates a `PENDING` parent to `RUNNING` when all recipients are terminal; that is a webhook/send-completion path, not a scheduler/manual-create entry path.
- Tests such as `apps/server/src/services/__tests__\phase7a-e2e.service.test.ts:465-470` explicitly seed the parent as `RUNNING` with the comment “must be RUNNING for worker to process.” There is no regression test for a scheduler-created `PENDING` parent with `PENDING` recipients.

**Impact**

Scheduled campaigns and manual create/rerun/rerun-failed/cancel-reset operations can remain `PENDING` indefinitely. If a human or webhook later promotes the parent, some deliveries may proceed, but the normal scheduler path does not. This is a P1 delivery blocker.

**Required fix**

Add a correct `PENDING -> RUNNING` transition, preferably a dedicated `markExecutionStarted` or extend `markExecutionRunning` to accept `PENDING` and `PAUSED` with explicit `startedAt`/attempt semantics. Use that function in `ensureExecutionRunning`, and add a regression test that creates a scheduler/manual execution with `PENDING` recipients and verifies one cycle sends or attempts delivery, with no double-send. Reconcile the comments that claim `PENDING -> RUNNING` works through the current utility. Do not rely only on the webhook manual promotion.

### P1-2 — Missing `allowRepeat` route/UI wiring

**Evidence**

- `apps/server/src/controllers/campaignSafety.controller.ts:123-145` defines `allowRepeatExecution` with `denyUnlessAdmin`, `confirm === true`, ownership lookup, `allowRepeat: true`, and `REPEAT_AUTHORIZED` audit.
- `apps/server/src/routes/campaigns.routes.ts:11-22` imports `stopExecution` from `campaignSafety.controller`, but not `allowRepeatExecution` or pause/resume from that controller. Lines 47-56 define the execution routes; none is `/allow-repeat`.
- `apps/web/src/pages/Safety.tsx:219-265` defines `runCampaign('allow-repeat')` and posts `/api/campaigns/:id/execution/:executionId/allow-repeat` with `{ confirm: true }`.
- `apps/server/src/services/deliveryGate.service.ts:163-185` requires `execution.allowRepeat` to bypass a prior `SENT/DELIVERED/READ` recipient in the same campaign.

**Impact**

The UI action and intended API path fail (likely 404), and repeat delivery cannot be authorized through that flow. This is a P1 functional blocker for rerun/repeat operations that require consent to re-message.

**Required fix**

Mount the existing `allowRepeatExecution` on the correct route with ADMIN authorization and `confirm` handling, or add an equivalent audited ADMIN route. Add an integration test for 200/403/400 and verify the UI action updates `allowRepeat` and the delivery gate. Also decide whether PRO should be permitted; the controller currently requires ADMIN.

### P1-3 — Missing role enforcement on create/rerun/cancel and destructive cancel reset

**Evidence**

- `apps/server/src/controllers/campaignExecution.controller.ts:76-134` is `createExecution`; it creates a new execution and writes `EXECUTION_CREATE` audit. It has no role check.
- `apps/server/src/controllers/campaignExecution.controller.ts:147-212` is `rerunExecution`; it creates a new execution and writes `EXECUTION_RERUN`. It has no role check.
- `apps/server/src/controllers/campaignExecution.controller.ts:426-493` is `cancelExecutionRoute`; it uses only the campaign ID, has no role check, and when the latest execution is not cancellable and the campaign is `READY`, deletes `CampaignExecutionRecipient` rows and the execution, then creates a replacement snapshot with `allowExpiredSchedule: true`. It writes `EXECUTION_CANCEL`.
- `apps/server/src/routes/campaigns.routes.ts:47-56` has `POST /:id/execution` (line 47) and `POST /:id/execution/rerun` (line 49) without `requireRole`; `POST /:id/execution/cancel` (line 55) is only `cancelExecutionRoute` after the router-wide `requireAuth`.
- For comparison, pause/resume/stop/rerun-failed/send routes use `requireRole(ROLE.ADMIN, ROLE.PRO)` or `ROLE.ADMIN` at lines 51-56.

**Impact**

Any authenticated user can create/rerun/cancel executions. `cancel` can delete execution/recipient history and replace the execution on a READY campaign. With P1-1 fixed, `create`/`rerun` could trigger sends without the intended role. This is a P1 authorization and data-integrity blocker.

**Required fix**

Require `ROLE.ADMIN`/`ROLE.PRO` for create/rerun/cancel according to the intended policy, or ADMIN for cancel. Make the cancel-reset behavior explicit, audited, and preferably confirmation-gated; avoid silently deleting recipient history. Ensure reruns that contact already-sent recipients set or require `allowRepeat`. Add tests for 403/200 and for cancel reset semantics. Do not rely on route-level `requireAuth` alone.

### P1-4 — `CampaignExecution.scheduleId` unique constraint in migrations vs schema

**Evidence**

- `prisma/migrations/20260919000000_execution_foundation/migration.sql:5` declares `"scheduleId" TEXT UNIQUE`.
- `prisma/schema.prisma:181-185` has `scheduleId String?` with comments “No longer unique: the same campaign can be run again”; line 218 has only `@@index([scheduleId])`.
- A search of all migration SQL found no later `DROP INDEX`/`DROP CONSTRAINT`/table rebuild for `CampaignExecution.scheduleId`.
- `apps/server/src/services/campaignScheduler.service.ts:21-23` documents that `CampaignExecution.scheduleId` is indexed but not unique, because a campaign may be rerun.

**Impact**

A fresh database built by replaying the migration chain will enforce uniqueness on `scheduleId`, so rerun/new executions with the same schedule can fail. `prisma db push` may alter the database differently from the migration history, producing drift. The live database’s actual constraint/history was not queried, so this is a static release blocker.

**Required fix**

Add a migration that drops the unique index/constraint (table rebuild if SQLite requires it) or otherwise reconcile the migration chain with the current schema. Verify a fresh `prisma migrate deploy` and a rerun scenario, then verify `db push`/deploy parity if that path is used. Update the runbook and add a test for two executions on the same schedule. Do not simply change the schema without a migration.

## 3. P2 Findings

### P2-1 — OpenWA test send is unavailable / misleading

**Evidence**

- `apps/server/src/controllers/whatsapp.controller.ts:11-14` documents `sendTest` as a single Official adapter send.
- `whatsapp.controller.ts:32-49` requires `isOfficialProviderConfigured(config)` and returns `WHATSAPP_CONFIGURATION_INVALID` with `"Official WhatsApp provider configuration is incomplete."` for any non-official config, including `openwa`.
- `whatsapp.controller.ts:92` builds the adapter, but only after the official check; the OpenWA branch is in `getStatus`, not `sendTest`.
- `apps/server/src/routes/whatsapp.routes.ts:8-11` exposes only ADMIN-only `/status` and `/send-test`.
- `apps/server/src/controllers/settings.controller.ts:13-15` defines `getWhatsAppTokenConfigured()` as `!!process.env.WHATSAPP_ACCESS_TOKEN`, and line 171 exposes it; this is Meta-only.
- `apps/server/src/services/whatsapp/whatsappProvider.ts:71-95` does support selecting OpenWA when the typed config is `openwa`; the gap is the test-send controller/route, not the campaign adapter.

**Impact**

An intended OpenWA production deployment can use campaign delivery, but the operator test-send path is blocked/misleading. `settings` may show the Meta token flag even when OpenWA is configured. This is a P2 operational finding.

**Required fix**

Either implement an OpenWA test send through `OpenWAWhatsAppAdapter` and return provider-specific errors, or clearly document `/send-test` as Meta-only and add a separate OpenWA test endpoint. Align `settings` to report the configured provider/token appropriately. Add tests for official, OpenWA, and unconfigured cases.

### P2-2 — Pause guard inconsistency and duplicate safety handlers

**Evidence**

- `apps/server/src/controllers/campaignExecution.controller.ts:218-267` pauses the latest execution without checking `isSendingBlocked()` or `isRestoreActive()`.
- `campaignExecution.controller.ts:273-353` checks both before resume, and `campaignSafety.controller.ts:81-121` has its own pause/resume implementation with session verification.
- Only `stopExecution` is imported by `campaigns.routes.ts` (line 21); pause/resume/allowRepeat from `campaignSafety.controller` are not mounted. `allowRepeat` has P1-2.

**Impact**

Pause can proceed during global stop or an active restore, and there are duplicate behavioral paths. This is lower severity than P1-1 but should be cleaned up before release.

**Required fix**

Centralize global-stop/restore/session checks, use one pause/resume implementation, and decide whether pause targets the latest or a specific execution. Add tests for global stop/restore and duplicate requests.

### P2-3 — Silent provider-config fallback and docs inconsistency

**Evidence**

- `apps/server/src/services/whatsapp/config.ts:131-150` catches invalid config and exposes `{ provider: 'none' }` plus a captured error; `whatsappProvider.ts:17-26` does the same for the cached adapter. Delivery is fail-closed (no sends) but not fail-fast at startup; operators may see “unconfigured” instead of a clear config error.
- `docs/deployment/production.env.example:60-62` says `'none'` (default) or `'official'` disables OpenWA delivery; `'official'` actually enables Meta delivery. This is a documentation error.
- `apps/server/src/controllers/settings.controller.ts:13-15,171` reports only the Meta access token.

**Impact**

Misleading startup/test behavior and documentation. Fail-closed behavior prevents accidental sends, but operational visibility is poor.

**Required fix**

Log/fail fast or explicitly surface provider/config errors at startup or `/status` for the selected provider. Correct the production example. Report the selected provider and its required credential state, not only the Meta token. Add a test for invalid official/OpenWA config.

## 4. Release Baseline, Build Skew, and Deployment Package

### 4.1 Git state

Recovery-final:

- Branch `fix/openwa-reliability-recovery-20261126`; HEAD `17241a43d7bd943a129a3c3b573db9a0a0799b1f`; parent `6f3af70`.
- 0 staged, 40 unstaged (39 modified + 1 deleted), 94 untracked files; total 134.
- The deleted tracked file is `apps/server/src/services/whatsapp/provider.ts`.
- No commit/tag contains the recovery changes. `17241a43` is the last committed baseline but lacks the recovery/safety work.
- `git diff --check` reports 7 LF/CRLF warnings on modified files and `apps/server/src/services/backup/backup.service.ts:457: trailing whitespace` (`+   * `).
- Untracked entries include required production source/tests plus duplicates/temp files (`*.recovery-backup-*`, `Dashboard.updated.tsx`/`.replacement`, duplicate `prisma/apps/...`, patch/archive/test scripts). Do not `git add -A`; stage only reviewed paths.

Other worktrees:

- `japa-message-cms` (canonical GitHub repo): 24 unstaged/32 untracked/0 staged; partial dirty worktree.
- `japa-message-cms-openwa-fix`: 28 staged/0 unstaged/0 untracked; partial safety patch, not a complete baseline.
- `japa-cms-work` and `japa-cms-deploy`: older/incomplete builds, not full recovery baselines.

### 4.2 Build skew

- Recovery-final server `dist`: 119 files, 1,382,940 bytes; `index.js` SHA-256 `144DCF6BA12C1BA4A28B9C1852E6A79D08C9E79AB126AA76EECCC1D1B8D7E75A`.
- Recovery-final web `dist`: 7 files, 1,843,936 bytes; `index.html` SHA-256 `B832C578BA3F6A5B39A63BBFE93FC87B6AAE05CF5B8304963A7856F67C514D09`.
- Canonical `japa-message-cms` server `dist`: 84 files, 677,841 bytes; `index.js` SHA-256 `CC1BBE7B088AB0C781DC139379DAB02518E432053A4831A13DA216E1DEFF48F3`.
- `japa-cms-work` server `dist`: 81 files, 633,905 bytes; `index.js` SHA-256 `8C563121AD930CCDB91B004426ECBAD689BD034398C99E5DD0620E060F018773`.
- Deployment package server `dist`: 2 files, 18,427 bytes (`db.js`/`index.js` only); `index.js` SHA-256 `ADD075B439DBE99377278D605B4BF0684F83A7F761CC2473DB84949009C9FC8B`. It cannot boot as packaged.
- The recovery builds include recovery/safety features but are not commit-verified. Rebuild from a clean reviewed commit/tag.

### 4.3 Schema and deployment package

- Recovery-final schema: 12,721 bytes, SHA-256 `3176D5391243603405634A56946A473A20F80B2B3237EAF3E5F4F60C2F071042`, 18 models, 11 migrations.
- Canonical/deploy schema: 8,832 bytes, SHA-256 `4508EE149550F6188D78300FCABAD44D3321E01569401E8BC5AE1D9BF4CE9F1D`, 13 models, 6 migrations; missing safety models/columns.
- Deploy manifest: 15,477 files, 337,946,931 bytes, generated `2026-12-02T18:57:45.2916073+05:30`, package size 2,705,836, SHA-256 `11E7CBFFDACEF5ECDD78B6C9E593019610F39FD25B0F2CC3DC180C59346C1B1B`; includes old schema/migrations, incomplete server `dist`, and node_modules. It is not authoritative.
- 10B.1 contains the full archive table. None is a current clean build: `japa-message-cms-recovery-final.zip` is a 368,586,704-byte RAR including `.git`/node_modules, with no `restoreGuard` entries and stale dist markers; `japa-cms-release.zip` is an old build; `japa-backup-redesign-release.zip` is an old server-only build; `cms-recovery-patch.zip` is a source/test patch; `japa_message_operations_cms_ui.zip` is UI mockups; `audit-deliverables.zip`, `backup-types-fix.zip`, and `executionQueueWorker-recovered-fixed.zip` are intermediate patches.

### 4.4 Release recommendation

Do not deploy `japa-cms-deploy\japa-message-cms`, do not label `17241a43` alone as final, and do not use the dirty recovery tree or any existing archive as the release candidate. After P1 fixes and cleanup, create a reviewed commit/tag from a clean tree, rebuild server/web, regenerate the manifest, and redeploy. Include a fresh migration test and a clean rebuild in the release gate.

## 5. Migration and Schema Review

- 11 migration directories: 6 tracked (`20260912190343_recipient_schema_update`, `20260919000000_execution_foundation`, `20260920000000_scheduler_consumption`, `20260920000100_security_admin_hardening`, `20260930000000_user_roles`, `20261001120000_user_profile`) and 5 untracked (`20260918000000_create_media_message_campaign_tables`, `20261126000000_provider_state`, `20261126010000_delivery_safety`, `20261130000000_add_missing_phase_c_columns`, `20261130000001_add_missing_recipient_execution_columns`).
- `20261126010000_delivery_safety` adds `allowRepeat`, `GlobalStop`, `InFlightRequest`, `RecipientSuppression`, and `RecipientSendClaim`; the schema matches.
- `20261130000000_add_missing_phase_c_columns` adds `ProviderState.providerAuthFailed`, `CampaignExecution.holdReason/holdAt/holdActorId`; `20261130000001_add_missing_recipient_execution_columns` adds `Recipient.lastMessageAt` and missing `CampaignExecutionRecipient` columns; the schema matches.
- The only migration/schema content conflict found is `CampaignExecution.scheduleId` in P1-4.
- The runbook/deploy Step 6 chooses `prisma db push`; live migration history reportedly lacks three migration records, so replay/fresh-DB behavior was not independently verified. Treat migration replay and `db push` parity as required release gates.

## 6. What Is Sound

- `campaignExecution.util.ts:40-47` includes the intended `PENDING -> RUNNING` transition; the bug is the implementation helper, not a missing state-machine declaration.
- `executionQueueWorker.ts` has deliberate in-flight/retry/UNCERTAIN handling, terminal reconciliation, global-stop checks, session protection, and deadline checks; the issue is the parent-status gate and the broken `ensureExecutionRunning` helper.
- `resumeExecution` and the safety controller implement global-stop/restore/session checks; the delivery gate enforces consent, suppression, duplicate, cooldown, and `allowRepeat`.
- `campaignSafety.controller.allowRepeatExecution` has the intended ADMIN/confirm/audit policy; only the route wiring is missing.
- `/status` supports OpenWA configuration/verification; `whatsappProvider` selects OpenWA for typed `openwa` config; the gap is test-send/settings, not campaign delivery selection.
- `20261126010000` and `20261130000000/01` schema additions match their migrations.
- Backup/restore design was covered by 10A; this review did not re-open it.

## 7. Recommended Remediation Order

1. Fix P1-1: correct `PENDING -> RUNNING`, add a scheduler/manual creation regression test, and verify no double-send.
2. Fix P1-2: mount `allowRepeatExecution` with ADMIN/confirm/audit, wire the UI, and test 200/403/400.
3. Fix P1-3: enforce roles on create/rerun/cancel, make cancel reset explicit/audited, and ensure rerun repeat consent. Add authorization tests.
4. Fix P1-4: add the unique-constraint migration, verify fresh `migrate deploy`, rerun behavior, and `db push`/deploy parity.
5. Fix P2-1/P2-2/P2-3: OpenWA test send, pause guard centralization, provider error visibility, docs, and settings token reporting.
6. Clean the working tree: stage only reviewed production paths, remove/ignore duplicates and temp files, resolve line-ending/trailing-whitespace issues, and do not commit a partial/junk tree.
7. Rebuild from a clean reviewed commit/tag; run typecheck/build/tests, fresh migration test, and runtime worker/auth tests. Regenerate the deployment manifest and redeploy.
8. Re-review the resulting release candidate and record the final commit/tag/hash/build digest.

## 8. Stop Point

This is a report-only phase. No remediation, source change, configuration change, database change, migration, deploy, commit, push, secret rotation, or infrastructure action was performed. Do not deploy the current recovery-final tree, the deploy package, or label `17241a43` as the release. Await review/approval before remediation.

**Stop point:** Wait for review and approval before implementing P1/P2 fixes or changing the release baseline.