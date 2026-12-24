# PHASE 10B.4 — MIGRATION AND SCHEMA INTEGRITY AUDIT

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase type:** READ-ONLY AUDIT  
**Audit date:** 2026-12-23 (UTC)  
**Scope:** Prisma schema integrity, migration history, database compatibility, application-level schema references, and database non-mutation evidence.  
**Result:** Audit complete. **No fixes, migrations, seeds, restores, deployments, or production-code changes were made.** Phase 10B.5 was not started.

---

## Classification key

| Label | Meaning |
|---|---|
| **CONFIRMED DEFECT** | The defect is directly evidenced by source, migration SQL, schema, or a read-only database observation. |
| **POTENTIAL DEFECT** | A plausible defect/integrity gap exists from static evidence, but the runtime consequence was not executed (prohibited in this phase). |
| **NO ISSUE FOUND** | Checked and found consistent for the specific item. |
| **UNVERIFIED** | Cannot be determined from the available read-only evidence; requires execution or an isolated replay. |

Findings are numbered **F-01 … F-16**. Severity is Critical / High / Medium / Low.

---

## 1. Executive summary

The **working tree** is internally consistent at the TypeScript/Prisma-client level: `prisma validate` passes, the generated client includes the current fields (including `breakerProbeOwner`/`breakerProbeEpoch` and the non-unique `CampaignExecution.scheduleId`), and both `tsc --noEmit` checks pass. The application code and the current schema agree with each other and with the live `japa.db` for the `scheduleId` model: `CampaignExecution.scheduleId` is **nullable and non-unique**, and the live database contains two executions sharing one `scheduleId`.

The **migration chain and deployment metadata are not consistent** with that working tree. Three release-blocking defects were confirmed:

1. **`20260919000000_execution_foundation/migration.sql:5` declares `"scheduleId" TEXT UNIQUE`, while `prisma/schema.prisma:182-185` declares `scheduleId String?` with only `@@index([scheduleId])`.** A fresh migration replay therefore enforces uniqueness that the schema, the application, and the live database do not have. “Run Again” and “Rerun Failed” both create a new execution that inherits the same `scheduleId` (`campaignExecution.util.ts:635-652`, controller `:173-176`/`:383`). On a migration-built database the second insert raises `P2002`; the scheduler explicitly treats `P2002` as “already consumed” (`campaignScheduler.service.ts:256-270`) and would mark the schedule consumed and return the old execution, while `createRerunFailedExecution` has no `P2002` handling. The live database is not affected because it is non-unique and already contains two rows with the same `scheduleId`.
2. **`20261126000000_provider_state/migration.sql:5-17` creates `ProviderState` without `breakerProbeOwner`/`breakerProbeEpoch`, but `prisma/schema.prisma:291-292` declares both and `cooldown.service.ts:39,53-69,89-90` selects/updates them.** A fresh migration replay would create a `ProviderState` table lacking two columns that the application reads, producing Prisma “no such column” runtime errors. The live `japa.db` has the columns (it was not built from the migration chain), but the before-phase1 backup does not.
3. **Five of the eleven migration directories are untracked in Git, including the baseline `20260918000000_create_media_message_campaign_tables`.** The Git-tracked chain is `20260912190343 → 20260919000000 → 20260920000000 → 20260920000100 → 20260930000000 → 20261001120000`; it skips `20260918000000`, which created `CampaignSchedule`/`Campaign`/`Message`/`Media` that `20260919000000` references. `prisma/schema.prisma` is also modified and the later schema additions are uncommitted. A checkout/deploy from the committed branch would not reproduce the working-tree schema/migration set.

Additional findings:

- **Both protected databases have no `_prisma_migrations` table.** `prisma migrate status` exits 1 and reports all 11 migrations as not applied. The databases appear to have been brought to the current schema by `db push`/manual schema changes rather than the migration chain. Applying the existing chain as-is to them would attempt to recreate existing tables and fail; `migrate dev` would see drift.
- **`japa.db` was modified after the prior non-mutation evidence.** `PHASE_10B_2A`/`:46` and `PHASE_10B_2C`:41 recorded `japa.db` at **401,408 bytes** and “untouched.” The current file is **442,368 bytes**, last written **2026-12-23T16:54:13Z**, and contains synthetic `HTTP7A` campaign/recipient/test-admin data plus two `CampaignExecution` rows sharing one `scheduleId` (created 16:54:13.220Z/.274Z). `PHASE_10B_3G` was written at 16:54:52Z and claims “no protected DB” change, 39 seconds after the write. The prior “untouched” claim is stale for `japa.db`; the before-phase1 DB still matches its recorded size. The attribution of the 16:54:13Z write (which test/manual process) is **UNVERIFIED**.
- **`japa-before-phase1-20261210-221225.db` is schema-incompatible with the current schema in exactly two columns**: it lacks `ProviderState.breakerProbeOwner` and `ProviderState.breakerProbeEpoch`. It also has zero `CampaignExecution`/`CampaignSchedule` rows. Restoring it into the current application without the missing-column migration would break `ProviderState` queries, and the current migration chain would not add the columns.
- **A stale test assertion contradicts the current design.** `test-4-5.cjs:93` still asserts “scheduleId is unique”; `test-5-6.cjs:232` correctly asserts it is no longer unique. The current schema is non-unique.
- **The schema comment at `prisma/schema.prisma:149-150` is stale**, still describing “the unique CampaignExecution.scheduleId row” as the idempotency guarantee, while lines 182-184 say it is no longer unique and reruns create multiple rows.

Read-only validation performed: `prisma validate` (exit 0, valid), `prisma migrate diff --from-migrations --to-schema` (exit 0, 79 lines of drift: drop the scheduleId UNIQUE, add `breakerProbeOwner`/`breakerProbeEpoch`, plus cosmetic index/default representation differences), `prisma migrate status` against `japa.db` (exit 1, 11 unapplied), `tsc --noEmit` for server and web (exit 0), and read-only `node:sqlite` inspections of both protected databases (`integrity_check: ok`, `foreign_key_check` empty, no `_prisma_migrations`). No migration, seed, restore, reset, or protected-database write was executed.

---

## 2. Workspace verification

### 2.1 Path and structure

- Confirmed workspace: `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`.
- The shell’s default working directory was `C:\Users\DELL\Desktop\Bulk send guruvara`; all project commands used the absolute workspace path or an explicit `workdir`.
- Top-level entries include `apps/`, `docs/`, `node_modules/`, `prisma/`, `storage/`, `tests/`, numerous root-level `test-*.cjs`/`.mjs`/`.mts` harnesses, and prior-phase audit reports.
- Prisma schema: `prisma/schema.prisma` (12,721 bytes).
- Migrations: `prisma/migrations/` with 11 directories plus `migration_lock.toml`.
- Prisma data: `prisma/data/japa.db` (442,368 bytes) and `prisma/data/japa-before-phase1-20261210-221225.db` (364,544 bytes). No `-journal`/`-wal` sidecars were present.
- Tooling: Node `v24.18.0`; local Prisma/Prisma Client `5.22.0`; no `sqlite3` CLI, so read-only inspection used Node’s built-in `node:sqlite` with `readOnly: true`.

### 2.2 Git status

`git status --short` (exit 0) reports **40 modified, 0 staged, 1 deleted, 112 untracked** (113 entries total including the deletion). The modifications include the server/web controllers/services and `prisma/schema.prisma`; the deletion includes `apps/server/src/services/whatsapp/provider.ts`; untracked items include the newer migration directories, test harnesses, `apps/server/services/`, `apps/server/src/controllers/__tests__/`, `apps/server/src/services/__tests__/`, and several reports/backups.

Relevant to this audit:

- `prisma/schema.prisma` is **modified** (working tree). The Git diff shows the working tree added `allowRepeat`, hold fields, `ProviderState`, `GlobalStop`, `InFlightRequest`, `RecipientSuppression`, and `RecipientSendClaim`; the HEAD schema predates them.
- **Tracked migration files (6):** `20260912190343_recipient_schema_update`, `20260919000000_execution_foundation`, `20260920000000_scheduler_consumption`, `20260920000100_security_admin_hardening`, `20260930000000_user_roles`, `20261001120000_user_profile`, plus `migration_lock.toml`.
- **Untracked migration directories (5):** `20260918000000_create_media_message_campaign_tables`, `20261126000000_provider_state`, `20261126010000_delivery_safety`, `20261130000000_add_missing_phase_c_columns`, `20261130000001_add_missing_recipient_execution_columns`.

### 2.3 Prisma version and provider

- `package.json` devDependencies: `prisma ^5.22.0`, `@prisma/client ^5.22.0`; installed versions are 5.22.0.
- `prisma/schema.prisma` datasource: `provider = "sqlite"`, `url = env("DATABASE_URL")`.
- `prisma/migrations/migration_lock.toml`: `provider = "sqlite"`.
- `.env` contains `DATABASE_URL="file:./data/japa.db"` (relative to the Prisma schema directory). No environment variables were changed.

### 2.4 Workspace debris observed (not authoritative)

- `prisma/phasei-5856.db` (278,528 bytes) and `prisma/test-phase-l.db-journal` (21,032 bytes) exist outside `prisma/data/`; the journal suggests an unclean/incomplete test database activity.
- `prisma/apps/server/src/...` contains a partial copy of server source (index, two controllers, three services) with no schema/migrations.
- `prisma/schema.prisma.recovery-backup-20261127-222652` and `prisma/schema.prisma.allowRepeat-backup2` are schema backups.
- These are not part of the authoritative schema/migration chain but can confuse deploys/backups. Classified **Low / observational (F-14)**.

---

## 3. Prisma schema audit

### 3.1 Models (18)

`Recipient` (:10), `RecipientTag` (:30), `Tag` (:41), `User` (:54), `LoginAttempt` (:73), `AuditLog` (:84), `Media` (:97), `Message` (:114), `Campaign` (:126), `CampaignSchedule` (:152), `CampaignExecution` (:179), `CampaignExecutionRecipient` (:226), `CampaignRecipient` (:259), `ProviderState` (:275), `GlobalStop` (:306), `InFlightRequest` (:319), `RecipientSuppression` (:333), `RecipientSendClaim` (:343).

### 3.2 Keys, constraints, relations, nullability, defaults

- **Primary keys:** all models use `@id`; composite keys are `RecipientTag` (none; it has an `id` PK plus a unique recipient/tag pair), `CampaignExecutionRecipient` (`@@id([executionId, recipientId])`), and `CampaignRecipient` (`@@id([campaignId, recipientId])`), and `RecipientSendClaim` (`@@id([campaignId, recipientId])`).
- **Uniques:** `Recipient.normalizedPhone`, `User.email`, `User.avatarMediaId` (optional), `Tag.name`, `Media.messageId` (optional), `CampaignSchedule.campaignId` (one schedule per campaign). `CampaignExecution.scheduleId` is **not** unique in the schema.
- **Relations/FKs:** main campaign chain is consistent: `Campaign.message → Message` (SetNull), `CampaignSchedule.campaign → Campaign` (Cascade), `CampaignExecution.campaign → Campaign` (Restrict), `CampaignExecution.schedule → CampaignSchedule` (SetNull), `CampaignExecutionRecipient.execution → CampaignExecution` (Cascade), `CampaignExecutionRecipient.recipient → Recipient` (Restrict), `CampaignRecipient` (Cascade/Restrict), `RecipientTag` (Cascade/Cascade), `User.avatar → Media` (SetNull). These match the migration FK actions.
- **Required vs optional:** snapshot fields on `CampaignExecution` (`messageBody` required, others optional) and `CampaignExecutionRecipient` (`whatsappNumber` required, `name` optional) are consistent with the migrations. Optional timestamps/enums are nullable; counters/statuses are non-null with defaults.
- **Defaults:** `status` defaults (`ACTIVE`, `DRAFT`, `PENDING`, `SCHEDULED`, `INACTIVE`, `closed`), `attemptCount` 0, `allowRepeat` false, singleton ids `singleton`, provider `openwa`, timestamps `now()`/`@updatedAt`. The migrations use equivalent SQLite defaults.
- **Enums/statuses:** Prisma has no `enum` blocks; statuses are `String` with application-level vocabularies. Only `User.role` has a DB `CHECK ('ADMIN','PRO')` (`20260930000000_user_roles/migration.sql`). Other statuses (`Campaign.status`, `CampaignSchedule.status`, `CampaignExecution.status`, `CampaignExecutionRecipient.status`, `ProviderState.breakerState`, `GlobalStop.state`, `InFlightRequest.state`) are not DB-constrained. This is a deliberate/incidental app-level enforcement gap, not a Prisma validation error.
- **Indexes:** all schema `@@index`s and uniques have corresponding migration indexes (`CampaignExecution` four indexes; `CampaignExecutionRecipient` recipientId/status/nextAttemptAt/providerMessageId; `CampaignSchedule` scheduledAt/status plus unique campaignId; `User` role; `LoginAttempt` two; `AuditLog` two; `InFlightRequest` two; etc.).
- **Timestamps:** `@updatedAt` is used on `User`, `Media`, `Message`, `Campaign`, `CampaignSchedule`, `CampaignExecution`, `CampaignExecutionRecipient`, `ProviderState`, and `GlobalStop`. The migrations use `DATETIME NOT NULL` (some with `DEFAULT CURRENT_TIMESTAMP`); Prisma’s `@updatedAt` is client-managed, so the extra DB defaults are representation differences, not functional defects.

### 3.3 Schema/migration consistency

`prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script` (exit 0) reported only:

1. `CampaignExecution` table redefinition to remove the `UNIQUE` on `scheduleId` (the migration has it; the schema does not).
2. `ProviderState` table redefinition to add `breakerProbeOwner` and `breakerProbeEpoch` (the migrations lack them; the schema has them).
3. `GlobalStop` redefinition due to `updatedAt` default vs `@updatedAt` representation.
4. Named unique indexes for `CampaignSchedule.campaignId` and `Media.messageId` instead of SQLite autoindexes from inline `UNIQUE`.

Items 1 and 2 are substantive. Items 3-4 are cosmetic/representation differences with no functional effect. No other column, nullability, default, relation, or index differences were reported.

### 3.4 Schema findings

- **F-01 / F-02** (detailed in Sections 4-5): the two substantive migration/schema contradictions.
- **F-08 (Medium, POTENTIAL):** `InFlightRequest` (:319), `RecipientSuppression` (:333), and `RecipientSendClaim` (:343) have no FK relations/constraints in the schema or migrations. `executionId`/`recipientId`/`campaignId` can reference nonexistent rows. `LoginAttempt.actorUserId` and `AuditLog.actorUserId` are intentionally optional audit references with no FK. This is a data-integrity gap, not a query-breaking defect.
- **F-09 (Medium, POTENTIAL):** status vocabularies are application-only except `User.role`. A direct SQL write can store invalid statuses in campaign/execution/recipient/provider/global-stop tables. The app validators mitigate this, but DB-level enforcement is absent.
- **F-13 (Low, informational):** `safety.controller.ts:298,344` explicitly handles `'EDITOR'`, but the `User.role` CHECK and `roles.util.ts` allow only `ADMIN`/`PRO`; the EDITOR branch is defensive/unreachable through a DB-stored role. The tests mock EDITOR. Not a production authorization bypass.
- **NO ISSUE FOUND:** model set, PK/unique design, main FK actions, nullability, defaults, index coverage, and timestamp handling are consistent between the working schema and the migration chain apart from F-01/F-02. `prisma validate` passes and `tsc` passes.

---

## 4. scheduleId mismatch investigation

### 4.1 What `scheduleId` means

There are two related but distinct identifiers:

- **`CampaignSchedule.id`** — the schedule row’s primary key (the “WHEN” plan). This is what the scheduler, dashboard, and schedule controller call `schedule.id`/`scheduleId` in some places.
- **`CampaignExecution.scheduleId`** — a nullable FK to `CampaignSchedule.id`, recording which plan an execution belongs to. It is optional because unscheduled campaigns/re-runs can exist.

The codebase uses the name `scheduleId` for both in different files, which is the source of confusion. This is a naming ambiguity, not by itself a type mismatch: both are `String`.

### 4.2 Trace

| Layer | Evidence | Conclusion |
|---|---|---|
| Prisma schema | `prisma/schema.prisma:182-185` `scheduleId String?`; `:206` relation `schedule CampaignSchedule? @relation(fields: [scheduleId], references: [id], onDelete: SetNull)`; `:218` `@@index([scheduleId])`; comment `:149-150` says “unique … row” | Type is string/optional; FK is correct; **not unique**, contradicting the stale comment and the migration |
| Migration SQL | `20260919000000_execution_foundation/migration.sql:5` `"scheduleId" TEXT UNIQUE`; `:22` FK; `:41` non-unique index | **UNIQUE in the migration**, inconsistent with schema/live DB |
| TypeScript/interfaces | `campaignExecution.util.ts:456,471` `scheduleId: string \| null` (execution); `istDeadline.util.ts:31` execution `scheduleId: string \| null`; `campaignScheduler.service.ts:55` `scheduleId: string` but it is **CampaignSchedule.id** for consumption/failure; web `Dashboard.tsx:8,67` `schedule.scheduleId` is **CampaignSchedule.id** from the dashboard API | Types are consistent per entity; the name is overloaded |
| Controllers | `campaignExecution.controller.ts:173-176` `createExecutionSnapshot(..., { allowRerun: true })` for Run Again; `:383` `createRerunFailedExecution` for Rerun Failed; `campaignSchedule.controller.ts` uses `where: { id: existing.id }` and audit `scheduleId: created.id` (CampaignSchedule.id) | Run Again/Rerun Failed create a new execution with the same `CampaignExecution.scheduleId`; schedule management uses CampaignSchedule.id |
| Services | `campaignExecution.util.ts:166-174` reuse guard only when `!allowRerun`; `:211-224` create with `scheduleId: schedule.id`; `:635-652` rerun-failed creates with `scheduleId: latestExecution.scheduleId ?? null`; `campaignScheduler.service.ts:22-25` documents non-unique and uses `scheduleId` as CampaignSchedule.id for consume/failure; `:256-270` handles `P2002` as already-consumed | Application logic assumes multiple executions per schedule; scheduler also defensively handles a unique violation |
| Database queries | No `findUnique({ where: { scheduleId } })` on `CampaignExecution` (such a call would require a unique field and would fail `tsc`); reuse/rerun use `findFirst({ where: { scheduleId }, orderBy: { createdAt: 'desc' } })`; scheduler uses `findFirst` and `updateMany` on `CampaignSchedule.id` | Queries match the non-unique model; no unique-only lookup exists |
| Execution/scheduling workflow | Scheduler consumes a `CampaignSchedule`, calls `createExecutionSnapshot`, then marks `CampaignSchedule.consumedAt`; “Run Again” passes `allowRerun`; “Rerun Failed” inherits `scheduleId`/`scheduledAt` from the latest execution and creates a PENDING execution with only FAILED recipients | Reruns intentionally produce multiple rows per schedule; the scheduler’s consumed marker is the per-cycle idempotency guard |
| Tests/fixtures | `test-4-5.cjs:93` expects unique; `test-5-6.cjs:232` expects non-unique; `campaignExecution.rerun.test.ts`, `phase7a-e2e.service.test.ts`, `tests/rerunFailed.test.ts`, `tests/mockCampaignWorker.test.ts` create multiple executions/re-runs with the same `scheduleId`; the live DB has two rows with one `scheduleId` | Current tests/design assume non-unique; one old test is stale |

### 4.3 Is the type consistent?

Yes. All application and schema references use `String` (Prisma `String?` / SQLite `TEXT`). There is no number/ObjectId/UUID mismatch. The “mismatch” is about **uniqueness**, not type.

### 4.4 Does the database column exist and is the relation correct?

Yes. Both protected databases have `CampaignExecution.scheduleId TEXT` and FK `scheduleId → CampaignSchedule.id ON DELETE SET NULL ON UPDATE CASCADE`. The live `japa.db` has a non-unique index `CampaignExecution_scheduleId_idx`; the before DB has the same DDL. The schema relation is correct.

### 4.5 Can the mismatch cause runtime failures?

**On a fresh database rebuilt from the migration chain: yes, definitively.**

- `20260919000000` creates `CampaignExecution.scheduleId TEXT UNIQUE`. The application’s “Run Again” (`allowRerun: true`) and “Rerun Failed” (inherits `latestExecution.scheduleId`) intentionally create a second row with the same schedule. The insert would fail with Prisma `P2002` (unique constraint).
- `campaignScheduler.service.ts:256-270` catches `P2002`, treats it as a concurrent creation, finds the newest execution for the schedule, marks the schedule consumed, and returns `ALREADY_CONSUMED` with the **old** execution. A legitimate rerun would be misclassified as already consumed and the schedule would be marked consumed.
- `createRerunFailedExecution` (`campaignExecution.util.ts:635-652`) has no `P2002` handling; the controller would return 500 `INTERNAL_ERROR` for the rerun-failed request. The duplicate-protection query in that function looks for an existing PENDING execution with the same recipient set, not for the unique constraint, so it would not prevent the unique failure.
- The scheduler’s `reconcileConsumedSchedules` (`:304-316`) could also mark a schedule consumed merely because it has any execution, which under a unique constraint is consistent with “one execution per schedule” but conflicts with the rerun design.

**On the current live database: no failure.** `japa.db` has two `CampaignExecution` rows with the same `scheduleId` (`cmy0dhbz1001um29eljejn1w7`), one `PAUSED` and one `PENDING`, created 2026-12-23T16:54:13.220Z/.274Z. The index is non-unique and `PRAGMA foreign_key_check` is empty. The live data demonstrates the intended non-unique/rerun behavior.

**Classification:** F-01 is a **CONFIRMED DEFECT** in the migration chain (migration text and schema disagree; the migration enforces a constraint the schema/application do not). The live-database behavior is **NO ISSUE FOUND** for the current data; the fresh-migrate runtime consequence is a logical inference, not executed, because executing migrations is prohibited in this phase.

### 4.6 Supporting evidence and stale artifacts

- Live DB: two rows, same `scheduleId`, different `id`/`status`/54 ms apart; `CampaignSchedule` row exists with `consumedAt: null`, `status: SCHEDULED`, `scheduledAt: 2026-12-25T04:30:00Z`.
- `test-4-5.cjs:93` stale unique assertion; `test-5-6.cjs:232` current non-unique assertion.
- `prisma/schema.prisma:149-150` stale “unique … row” comment.
- The before-phase1 backup also has the non-unique DDL (no UNIQUE), so it is consistent with the current schema, not with migration `20260919`.

---

## 5. Migration history audit

### 5.1 Chronological inventory (on disk)

| # | Migration | Purpose | Destructive? | Schema coverage |
|---|---|---|---|---|
| 1 | `20260912190343_recipient_schema_update` | Create `User`, `Recipient`, `Tag`, `RecipientTag`; uniques/indexes | No | Base recipient/user tables |
| 2 | `20260918000000_create_media_message_campaign_tables` | Create `Media`, `Message`, `Campaign`, `CampaignSchedule`, `CampaignRecipient`; FKs/indexes | No | Campaign/message/media baseline (**untracked in Git**) |
| 3 | `20260919000000_execution_foundation` | Create `CampaignExecution` (with `scheduleId UNIQUE`) and `CampaignExecutionRecipient`; indexes/FK | No (constraint only) | Execution tables; **F-01** |
| 4 | `20260920000000_scheduler_consumption` | Add `CampaignSchedule.consumedAt/lastAttemptAt/lastError` | No (additive) | Scheduler bookkeeping |
| 5 | `20260920000100_security_admin_hardening` | Add `User.lastLoginAt`; create `LoginAttempt`, `AuditLog` + indexes | No (additive) | Security/audit |
| 6 | `20260930000000_user_roles` | Add `User.role` NOT NULL DEFAULT 'ADMIN' CHECK ADMIN/PRO | No (additive CHECK) | Roles |
| 7 | `20261001120000_user_profile` | Rebuild `User` to add `displayName`, `assignment`, `avatarMediaId` + FK/unique/index | Table rebuild (data-preserving) | Profile/avatar |
| 8 | `20261126000000_provider_state` | Create `ProviderState` + singleton insert; **lacks breakerProbeOwner/epoch** | No (new table) | Provider state; **F-02** |
| 9 | `20261126010000_delivery_safety` | Create `GlobalStop` + insert, `InFlightRequest` + indexes, `RecipientSuppression`, add `CampaignExecution.allowRepeat`, create `RecipientSendClaim` | No (additive/new) | Delivery safety |
| 10 | `20261130000000_add_missing_phase_c_columns` | Add `ProviderState.providerAuthFailed`, `CampaignExecution.holdReason/holdAt/holdActorId` | No (additive) | Holds/auth block |
| 11 | `20261130000001_add_missing_recipient_execution_columns` | Add `Recipient.lastMessageAt`; add `CampaignExecutionRecipient` status/providerMessageId/errorCode/errorMessage/attemptCount/nextAttemptAt/sentAt/deliveredAt/readAt/webhookErrorCode/webhookErrorMessage/updatedAt + 3 indexes | No (additive) | Recipient execution tracking |

Timestamps are strictly increasing with no collisions or duplicate versions. Dependencies are satisfied on disk: `20260918` before `20260919` (FK target), `20260919` before `20261126010000`/`20261130000000` (added columns), `20260912` before `20260930`/`20261001` (User), `20261126000000` before `20261130000000` (ProviderState), `20260919` before `20261130000001` (CampaignExecutionRecipient). The migration lock is SQLite.

### 5.2 Git tracking vs on-disk history

- Tracked: 6 migration SQL files (listed in Section 2.2) + `migration_lock.toml`.
- Untracked: **5** migration SQL files, including `20260918000000` (the campaign/media/message baseline) and all four `20261126`/`20261130` safety/holder migrations.
- The tracked chain therefore **skips `20260918000000`**. A fresh checkout/deploy from the committed branch would apply `20260912` then `20260919`; `20260919` references `CampaignSchedule`, which does not exist yet, and the next tracked migration (`20260920000000`) does `ALTER TABLE "CampaignSchedule" ADD COLUMN`, which would fail because the table was never created. The current working tree has all 11 files on disk, so the live workspace is not affected, but the committed migration history is not reproducible.
- `prisma/schema.prisma` is modified and the newer schema models are uncommitted. A checkout would use the older HEAD schema, further diverging from the untracked migrations.

**F-03 (Critical, CONFIRMED DEFECT):** the repository migration/ schema tracking is incomplete and non-reproducible from Git. The on-disk chain itself is chronologically valid; the defect is tracking/content provenance. (The exact fresh-clone failure was not executed, per phase constraints, but the missing prerequisite table and `ALTER TABLE` make it a high-confidence consequence.)

### 5.3 Migration/DB history in the protected databases

Both `japa.db` and `japa-before-phase1-...db` **lack a `_prisma_migrations` table**. `prisma migrate status` with `DATABASE_URL` pointed at `japa.db` (exit 1) reported:

```
11 migrations found in prisma/migrations
Following migrations have not yet been applied:
20260912190343_recipient_schema_update
... (all 11) ...
To apply migrations in development run prisma migrate dev.
To apply migrations in production run prisma migrate deploy.
```

This means the databases were not migrated through Prisma’s migration journal (likely `db push`, manual DDL, or a restore). Consequences:

- `migrate deploy` would attempt all 11 against existing tables and fail (or require a reset), because the tables/columns already exist.
- `migrate dev` would detect drift and may attempt a reset/rewatch; not run here.
- The migration journal cannot be used to confirm what was applied or in what order.

**F-04 (High, CONFIRMED DEFECT):** neither protected DB is migration-managed; all 11 migrations are reported unapplied. This is an operational/deployment integrity defect. The databases are structurally compatible with the working schema (except the before backup’s two ProviderState columns), but their history is unrecorded.

### 5.4 `migrate diff` result (drift)

`prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script` (exit 0, 79 lines) produced:

- `RedefineTables` for `CampaignExecution` — new table has `scheduleId TEXT` (no UNIQUE), confirming the UNIQUE must be dropped/removed on a fresh migration path.
- `RedefineTables` for `ProviderState` — new table includes `breakerProbeOwner TEXT` and `breakerProbeEpoch INTEGER NOT NULL DEFAULT 0`, confirming these columns must be added.
- `RedefineTables` for `GlobalStop` — `updatedAt` default vs `@updatedAt` representation.
- `RedefineIndex` for `CampaignSchedule.campaignId` and `Media.messageId` — named unique indexes vs SQLite autoindexes.

No other differences. This is the authoritative drift report between the on-disk migration chain and the working schema.

### 5.5 Destructive operations and data migrations

- The only table rebuild is `20261001120000_user_profile`: it creates `new_User`, inserts all existing columns/rows (`createdAt, email, id, lastLoginAt, password, role, updatedAt`), drops `User`, renames, and recreates the unique email/avatar indexes and role index. It uses `PRAGMA foreign_keys=OFF`, `defer_foreign_keys=ON`, then restores them. It is data-preserving for existing rows, but it is a destructive-form operation (drop/rename) with a brief window; if interrupted, the table could be missing. It is the standard Prisma `redefineTables` pattern. Classified **Low / POTENTIAL (F-12)**.
- No `DELETE`/`DROP TABLE` of business data, no `UPDATE` rewrites of existing values, and no data-backfill migrations were found. The only inserts are singleton seed rows (`ProviderState` in `20261126000000:20-21`, `GlobalStop` in `20261126010000`) and the `User` rebuild copy.
- `20260918` creates `Media` before `Message` with a FK to `Message`. SQLite permits this (parent resolution is deferred); the parent is created later in the same file. This is non-obvious but valid.
- `20260930000000` adds a `CHECK` via `ALTER TABLE ... ADD COLUMN` with a constant default `'ADMIN'`; SQLite permits this when the default satisfies the CHECK. Existing rows receive `'ADMIN'` and comply.
- `20261130000001` adds `CampaignExecutionRecipient.updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`; existing rows receive the default. The schema’s `@updatedAt` is client-managed; the DB default is an insert default, not a conflict.

### 5.6 Missing/duplicate/conflicting/unsafe migrations

- **Missing:** `breakerProbeOwner`/`breakerProbeEpoch` (F-02). No later migration adds them. The before backup lacks them, and a restore plus the current chain would still lack them.
- **Untracked/incomplete Git history:** 5 migrations, including the `20260918` prerequisite (F-03).
- **No duplicate timestamps or conflicting migration names** on disk.
- **Unsafe destructive data operations:** none found beyond the data-preserving User rebuild (F-12).
- **Unsafe fresh-migrate behavior:** F-01 (UNIQUE) and F-02 (missing columns) are the concrete unsafe aspects. They would affect a fresh `migrate deploy`/`dev`, not the current live DBs (which are not migration-managed).

**Classification:** F-02/F-03 are **CONFIRMED DEFECT**; F-04 is **CONFIRMED DEFECT**; F-12 is **POTENTIAL DEFECT (Low)**. The chronology itself is **NO ISSUE FOUND**.

---

## 6. Application compatibility

### 6.1 Validation results

- `node node_modules/prisma/build/index.js validate --schema prisma/schema.prisma` → **exit 0**: “The schema … is valid.”
- `node node_modules/typescript/bin/tsc -p apps/server/tsconfig.json --noEmit` → **exit 0**, no output.
- `node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit` → **exit 0**, no output.
- The generated client at `node_modules/.prisma/client/schema.prisma` includes `breakerProbeOwner`/`breakerProbeEpoch` and the non-unique `CampaignExecution.scheduleId`, i.e., it matches the **working schema**, not the migration chain.
- No application code was modified. No `prisma generate`, `migrate dev`, `migrate deploy`, or build that writes project files was run.

### 6.2 Static schema-reference inspection

- All Prisma model/field references in the server/web source resolve against the generated client/working schema; `tsc` passes. There are no references to nonexistent models/fields in the checked source.
- `CampaignExecution.scheduleId` is read/created as optional/nullable; no code calls `findUnique` on it alone (which would require uniqueness). The scheduler’s `P2002` path and the rerun guards are consistent with a non-unique schema.
- Hold fields (`holdReason`, `holdAt`, `holdActorId`), `allowRepeat`, `attemptCount`, `consumedAt`, `lastAttemptAt`, `lastError`, `breakerProbeOwner`, `breakerProbeEpoch`, `providerAuthFailed`, and the recipient execution columns are all present in the working schema and used by the corresponding services/controllers.
- The 10B_2C report’s `PENDING → RUNNING` concern is **not present in the current code**: `campaignExecution.util.ts:277-303` adds the `PENDING → RUNNING` fallback after the `PAUSED → RUNNING` attempt. That earlier finding appears resolved in the working tree.
- The 10B_2C report’s “routes missing roles on create/rerun/cancel” is largely addressed for execution endpoints: `campaigns.routes.ts:47-57` applies `requireRole(ADMIN, PRO)` to execution create/rerun/pause/rerun-failed/send and `ADMIN` to resume/stop/cancel/allow-repeat. Campaign bulk/audience/finalize/schedule routes (`:32-44`) rely on the two-role model (PRO is allowed for campaigns/audience/scheduling) plus `requireAuth` at `:27`; there is no third stored role. This is consistent with `roles.util.ts` (ADMIN/PRO only).

### 6.3 Workflow review (execution, scheduling, recipient state, rerun-failed)

- **Scheduler:** picks due `SCHEDULED` + unconsumed schedules for `READY` campaigns, applies the same-day IST deadline filter, calls `createExecutionSnapshot`, marks `consumedAt`/`lastAttemptAt`, records failures without consuming, and hands off to the worker. Idempotency is the `consumedAt` marker plus a per-schedule lookup; the `P2002` handler is defensive for a unique constraint that the current schema does not have (F-01).
- **Run Again:** `rerunExecution` (`campaignExecution.controller.ts:147-212`) requires READY/non-archived, runs a pre-execution backup, calls `createExecutionSnapshot` with `allowRerun: true`, and creates a new execution with the same schedule and an immutable recipient/message/media snapshot. It returns 200 `EXECUTION_ALREADY_EXISTS` only if the reuse guard fired (which it does not under `allowRerun`); otherwise 201.
- **Rerun Failed:** `rerunFailedExecution` (`:362-424`) calls `createRerunFailedExecution`, which includes only recipients whose **latest** outcome is `FAILED`, excludes `SENT/DELIVERED/READ/UNCERTAIN/AMBIGUOUS/EXPIRED/PENDING/SENDING`, enforces the IST deadline, and creates a new PENDING execution inheriting `scheduleId`/`scheduledAt` from the latest execution. Duplicate protection checks for an existing PENDING execution with the same failed-recipient set. Under a migrated UNIQUE constraint (F-01), the insert would fail with `P2002` and the controller would return 500; under the current non-unique schema/live DB it works.
- **Recipient state:** `recipientStateMachine.ts` and `campaignExecution.util.ts:32` define `ALREADY_DELIVERED = SENT/DELIVERED/READ`; FAILED is retryable; UNCERTAIN/AMBIGUOUS/EXPIRED require separate handling. The rerun-failed eligibility logic matches this. No schema field is missing for these states/statuses.
- **Holds/provider safety:** `holdReason/holdAt/holdActorId` persist execution holds; `providerAuthFailed`, cooldown, breaker, probe owner/epoch, and `GlobalStop` persist delivery safety. The live DB has zero rows in `ProviderState`/`GlobalStop`, but `cooldown.service.ts:30-42` and `globalStop.service.ts` `ensureGlobalStop` upsert the singleton, so the code self-heals on first use. Direct reads before that would return null/fail-closed (the services are written fail-closed).
- **Claims/in-flight:** `RecipientSendClaim` and `InFlightRequest` support duplicate-send and crash recovery; they have no FK constraints (F-08), but the application uses them as operational claims/ledgers.

### 6.4 Application compatibility findings

- **F-01** is the main application-compatibility defect: the code is correct for the non-unique schema, but the migration chain would impose uniqueness and break reruns. The current working tree/live DB is **NO ISSUE FOUND** for this path.
- **F-02** would cause runtime Prisma errors on a migrated fresh DB (`no such column: ProviderState.breakerProbeOwner/breakerProbeEpoch`); the current live DB has the columns and `tsc` passes. **CONFIRMED DEFECT** in the migration chain; runtime consequence inferred, not executed.
- **F-07** is a **CONFIRMED DEFECT** in the test suite (stale unique assertion).
- **F-08/F-09** are **POTENTIAL DEFECTs** (orphan claims/in-flight/suppression rows; app-only status enforcement).
- **F-11** is a **LOW/INFO** observation: migration seeds are not reflected in the live DB (0 ProviderState/GlobalStop rows), but the code upserts.
- **NO ISSUE FOUND:** current schema references, nullability handling, create/update required fields, transition validation, rerun eligibility, IST deadline logic, and the two `tsc` checks.

---

## 7. Security and database non-mutation

### 7.1 Protected databases and inspection method

Protected databases (read-only only):

- `prisma/data/japa.db`
- `prisma/data/japa-before-phase1-20261210-221225.db`

All inspections used `node:sqlite` `new DatabaseSync(path, { readOnly: true })` and only `SELECT`/`PRAGMA` queries. No writes, migrations, seeds, restores, resets, or WAL/journal creation were performed. No `-journal`/`-wal` sidecars exist in `prisma/data`.

Hash/mtime evidence (before and after the audit; identical):

| Database | Size | SHA-256 | LastWriteTime |
|---|---:|---|---|
| `japa.db` | 442,368 | `27AB064ACF0718A32E52B86E7B4E5D251C2C75A8843835872F8AE271B55DD4C3` | 2026-12-23 22:24:13 +05:30 (= 16:54:13Z) |
| `japa-before-phase1-...db` | 364,544 | `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` | 2026-12-10 17:43:41 +05:30 |

The hashes/mtimes were identical before and after the read-only inspections. **The audit itself did not modify either protected database.** However, `japa.db`’s mtime (16:54:13Z) precedes this audit session (started ~16:59:53Z), so it was last written by some other process before this phase.

### 7.2 Prior non-mutation evidence vs current observations

- `PHASE_10B_2A_RECOVERY_SOURCE_REVIEW.md:44-48` states both DBs were left untouched and records `japa.db` at **401,408 bytes** and the before DB at **364,544 bytes**.
- `PHASE_10B_2C_CONTROLLED_CONSOLIDATION.md:41` repeats the same 401,408/364,544 sizes and “untouched.”
- Current: `japa.db` is **442,368 bytes** (larger by 40,960 bytes) with mtime 2026-12-23T16:54:13Z; the before DB is unchanged at 364,544 bytes with a 2026-12-10 mtime.
- `PHASE_10B_3F_HTTP_AUTHORIZATION_COMPLETION.md:17` and `PHASE_10B_3G_WORKER_STARTUP_INTEGRATION_TESTS.md:17` claim no protected DB changes. The 10B_3G report was written at 16:54:52Z, **39 seconds after** the `japa.db` mtime (16:54:13Z). The 10B_3F report was written at 16:42:00Z, before the write.
- **Conclusion:** the prior “untouched” evidence was accurate at the time of those reports, but it is **stale for `japa.db`** now. The before DB’s evidence still holds. The attribution of the 16:54:13Z write is **UNVERIFIED**; the timing is consistent with the 10B_3G test window, but no source/test referencing `HTTP7A` or the real `japa.db` was found, and 10B_3G claims to use a disposable DB. This should be treated as a test-harness/process traceability gap until the write is attributed.

### 7.3 `japa.db` contents (read-only)

The current `japa.db` contains synthetic/test data, not an apparent production dataset:

- Campaign `HTTP7A Campaign 14` (status `READY`), message `HTTP Message …`, recipients `HTTP7A Recipient 14/15` (masked `1555***14`/`1555***15`), user `test-admin@phase-p.local` (`ADMIN`).
- 2 `CampaignExecution` rows sharing `scheduleId` `cmy0dhbz1001um29eljejn1w7`: one `PAUSED` (created 16:54:13.220Z) and one `PENDING` (created 16:54:13.274Z); both `allowRepeat: false`, `attemptCount: 0`, `holdReason: null`.
- 1 `CampaignSchedule` row (`SCHEDULED`, `consumedAt: null`, `scheduledAt: 2026-12-25T04:30:00Z`) for that campaign.
- 1,317 `Message` rows, 2 `Recipient` rows, 1 `User`, 28 `LoginAttempt` rows, 2 `AuditLog` rows.
- **0** `ProviderState` rows and **0** `GlobalStop` rows, despite the migrations’ singleton inserts.
- `integrity_check: ok`; `foreign_key_check` empty; no `_prisma_migrations`.

The before-phase1 DB: 1 `User`, 9 `Recipient`, 22 `LoginAttempt`, 301 `AuditLog`, 0 `Campaign`, 0 `Message`, 0 `CampaignExecution`, 0 `CampaignSchedule`, 0 `ProviderState`/`GlobalStop`; it lacks `ProviderState.breakerProbeOwner/epoch`.

The presence of test-admin/HTTP7A data and duplicate-schedule executions in the file named `japa.db` suggests it is a test/development snapshot rather than a pristine production database. This is an observation/evidence-integrity issue (**F-05**, High), not a proof of production data exposure.

### 7.4 Denied HTTP requests and mutation

Static route/middleware review:

- `apps/server/src/routes/campaigns.routes.ts:27` applies `requireAuth` to the router; write routes `:30-60` apply `requireRole(ADMIN, PRO)` or `ADMIN` for execution controls, and the two-role model permits PRO for campaign/audience/scheduling operations. Unauthenticated requests stop at 401; wrong roles stop at 403 in the guarded routes.
- `backups.routes.ts` applies `requireAuth, requireRole(ADMIN)` to the whole router, including restore/delete/retention.
- `safety.routes.ts` applies `requireAuth`; handlers enforce ADMIN internally for activate/clear/resolve/add-suppression/clear-auth-block/clear-hold (per comments and the 10B_3F tests). Reads are available to authenticated users, with redaction for non-PRO roles.
- `auth.routes.ts` protects logout/change-password with `requireAuth`; login is unauthenticated by design.
- `webhook.routes.ts` is unauthenticated by design but relies on signature/verify-token checks that fail closed (`webhook.controller.ts`, `openwaWebhook.service.ts`); invalid signatures return 403/503 without processing.
- `messages.routes.ts`, `recipients.routes.ts`, `users.routes.ts`, `tags.routes.ts`, `media.routes.ts`, `imports.routes.ts`, `google-sheets.routes.ts`, and `whatsapp.routes.ts` likewise place writes behind `requireAuth`/`requireRole` or handler-level authorization; the static scan found no mutating route without an auth guard.

Prior HTTP authorization evidence (`PHASE_10B_3F`): rerun allows ADMIN/PRO and rejects EDITOR/unauth; cancel allows ADMIN only and rejects PRO/EDITOR/unauth; allow-repeat allows ADMIN only and rejects PRO/EDITOR/unauth. The full unified suite reportedly passed (412-413 tests). I did **not** re-run those HTTP tests against the protected database, because that could mutate records and is prohibited in this phase. The live denied-request behavior beyond the prior test evidence is therefore **UNVERIFIED** here (static review + prior test evidence only).

**No evidence was found that a denied (401/403) request mutates application records in the current source.** The concrete risk is process/data hygiene: `japa.db` contains test artifacts and was written at 16:54:13Z, and the prior non-mutation claims are stale for that file (F-05).

---

## 8. Severity register

| ID | Severity | Classification | Finding |
|---|---|---|---|
| F-01 | Critical | CONFIRMED DEFECT | `20260919000000` line 5 `scheduleId TEXT UNIQUE` conflicts with non-unique schema/app/live DB; fresh migrate breaks Run Again/Rerun Failed and scheduler misclassifies P2002. |
| F-02 | Critical | CONFIRMED DEFECT | `20261126000000` creates `ProviderState` without `breakerProbeOwner`/`breakerProbeEpoch`; schema (`:291-292`) and `cooldown.service.ts` require them; fresh migrate causes “no such column.” |
| F-03 | Critical | CONFIRMED DEFECT | 5/11 migrations untracked, including `20260918000000`; Git-tracked chain skips the campaign baseline; schema and later migrations uncommitted. Fresh clone/deploy is not reproducible. |
| F-04 | High | CONFIRMED DEFECT | Both protected DBs lack `_prisma_migrations`; `migrate status` exit 1 reports 11/11 unapplied; deploy/dev drift/reset risk. |
| F-05 | High | CONFIRMED OBSERVATION | `japa.db` grew from 401,408 to 442,368 bytes, mtime 16:54:13Z, contains HTTP7A/test-admin data and two duplicate-schedule executions; prior 10B_2A/2C “untouched” claims are stale; 10B_3G written 39s later claiming no DB change. Attribution UNVERIFIED. |
| F-06 | High | CONFIRMED DEFECT | `japa-before-phase1-...db` lacks `ProviderState.breakerProbeOwner/epoch` and has no executions; restoring it into the current app breaks ProviderState queries; the migration chain also lacks the columns. |
| F-07 | Medium | CONFIRMED DEFECT | `test-4-5.cjs:93` asserts scheduleId is unique, contradicting the schema and `test-5-6.cjs:232`; stale/contradictory test. |
| F-08 | Medium | POTENTIAL DEFECT | `InFlightRequest`, `RecipientSuppression`, `RecipientSendClaim` have no FK constraints/relations; orphan rows possible. |
| F-09 | Medium | POTENTIAL DEFECT | Status vocabularies are app-only except `User.role`; direct SQL writes can store invalid statuses. |
| F-10 | Low | CONFIRMED DOCUMENTATION | `prisma/schema.prisma:149-150` stale comment claims a unique execution scheduleId row. |
| F-11 | Low | CONFIRMED OBSERVATION | Live `japa.db` has 0 `ProviderState`/`GlobalStop` rows despite migration seeds; code upserts/self-heals. |
| F-12 | Low | POTENTIAL DEFECT | `20261001120000` User rebuild is the only destructive-form migration; data-preserving via INSERT SELECT, with interruption/window risk. |
| F-13 | Low | UNVERIFIED/INFO | `safety.controller.ts` EDITOR branch is unreachable under the ADMIN/PRO CHECK; tests mock EDITOR. Defensive only. |
| F-14 | Low | OBSERVATIONAL | `prisma/` debris (`phasei-5856.db`, `test-phase-l.db-journal`, `prisma/apps` copy, schema backups) is not authoritative and can confuse deploys/backups. |
| F-15 | — | NO ISSUE FOUND | `migrate diff` cosmetic differences (named unique indexes, `updatedAt` default vs `@updatedAt`) are representation-only. |
| F-16 | — | NO ISSUE FOUND | `prisma validate` exit 0; `tsc` server/web exit 0; live DB `integrity_check` ok; `foreign_key_check` empty; no sidecars; migration chronology/dependencies valid on disk; no destructive data ops beyond F-12; main FK/nullability/index consistency. |

**Critical/High summary:** F-01, F-02, F-03 are release-blocking for a fresh migration/checkout. F-04, F-05, F-06 are high-risk for deployment/restore/evidence integrity. F-07 is a medium test-suite defect. F-08/F-09 are medium potential data-integrity gaps. F-10–F-14 are low/informational.

---

## 9. Exact file paths and line references

Key references (all paths relative to the workspace root unless absolute):

- `prisma/schema.prisma:149-150` (stale unique comment), `:152-173` (`CampaignSchedule`), `:179-221` (`CampaignExecution`), `:182-185` (`scheduleId String?`), `:206` (schedule relation), `:218` (`@@index([scheduleId])`), `:226-257` (`CampaignExecutionRecipient`), `:259-273` (`CampaignRecipient`), `:275-304` (`ProviderState`), `:291-292` (`breakerProbeOwner/epoch`), `:297` (`providerAuthFailed`), `:306-317` (`GlobalStop`), `:319-331` (`InFlightRequest`), `:333-341` (`RecipientSuppression`), `:343-350` (`RecipientSendClaim`).
- `prisma/migrations/20260919000000_execution_foundation/migration.sql:5` (`"scheduleId" TEXT UNIQUE`), `:22` (FK), `:41` (index).
- `prisma/migrations/20261126000000_provider_state/migration.sql:5-17` (ProviderState without breakerProbe columns), `:20-21` (singleton insert).
- `prisma/migrations/20261126010000_delivery_safety/migration.sql` (GlobalStop/InFlightRequest/RecipientSuppression/allowRepeat/RecipientSendClaim).
- `prisma/migrations/20261130000000_add_missing_phase_c_columns/migration.sql` (providerAuthFailed/holds).
- `prisma/migrations/20261130000001_add_missing_recipient_execution_columns/migration.sql` (lastMessageAt/execution recipient columns/indexes).
- `prisma/migrations/20261001120000_user_profile/migration.sql` (User rebuild).
- `prisma/migrations/20260930000000_user_roles/migration.sql` (role CHECK).
- `prisma/migrations/20260918000000_create_media_message_campaign_tables/migration.sql` (untracked baseline).
- `apps/server/src/services/cooldown.service.ts:30-42` (upsert/create with `breakerProbeEpoch`), `:53-69` (select `breakerProbeOwner/epoch`), `:89-90` (reset).
- `apps/server/src/services/campaignScheduler.service.ts:22-25` (non-unique comment), `:256-270` (`P2002` handling), `:304-316` (reconcile), `:322-327` (markConsumed).
- `apps/server/src/utils/campaignExecution.util.ts:166-174` (reuse guard), `:211-224` (create with scheduleId), `:635-652` (rerun-failed inherits scheduleId), `:509-511` (schedule-independence comment).
- `apps/server/src/controllers/campaignExecution.controller.ts:147-212` (Run Again), `:362-424` (Rerun Failed).
- `apps/server/src/routes/campaigns.routes.ts:27,47-57` (auth/role guards).
- `apps/server/src/services/globalStop.service.ts` (`ensureGlobalStop` upsert; fail-closed reads).
- `test-4-5.cjs:93` (stale unique assertion).
- `test-5-6.cjs:232` (current non-unique assertion).
- `PHASE_10B_2A_RECOVERY_SOURCE_REVIEW.md:44-48` (prior sizes/untouched).
- `PHASE_10B_2C_CONTROLLED_CONSOLIDATION.md:41` (prior sizes/untouched).
- `PHASE_10B_3F_HTTP_AUTHORIZATION_COMPLETION.md:17` and `PHASE_10B_3G_WORKER_STARTUP_INTEGRATION_TESTS.md:17` (no-change claims).
- DB evidence: `prisma/data/japa.db` tables `CampaignExecution` (2 rows, same `scheduleId`), `CampaignSchedule` (1 row), `ProviderState`/`GlobalStop` (0 rows), no `_prisma_migrations`; `prisma/data/japa-before-phase1-...db` `ProviderState` DDL lacking `breakerProbeOwner/epoch`.
- Temp validation outputs (outside the workspace): `C:\Users\DELL\AppData\Local\Temp\kilo\validate.txt`, `migrate_diff.txt`, `migrate_status.txt`, `japa_db.txt`, `japa_before_db.txt`, `japa_focus.txt`, `japa_before_focus.txt`, `db_diff.txt`, `tsc_server.txt`, `tsc_web.txt`.

---

## 10. Commands executed and results

All commands were read-only or non-mutating. No migration/seed/restore/reset was executed.

| Command | Result |
|---|---|
| `git -C <workspace> status --short` | Exit 0; 40 modified, 0 staged, 1 deleted, 112 untracked (113 entries). Listed modified/untracked items including `prisma/schema.prisma` and 5 untracked migration dirs. |
| `Get-ChildItem prisma/migrations` | 11 migration directories + `migration_lock.toml`. |
| `Get-Content prisma/schema.prisma` | Full schema inspected (18 models). |
| `Get-Content` each `prisma/migrations/*/migration.sql` | All 11 migrations inspected; chronology/dependencies/destructive ops recorded. |
| `node node_modules/prisma/build/index.js validate --schema prisma/schema.prisma` | **Exit 0**; “The schema … is valid 🚀”. |
| `node node_modules/prisma/build/index.js migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script` | **Exit 0**; 79 lines; drift = drop `CampaignExecution.scheduleId` UNIQUE, add `ProviderState.breakerProbeOwner/epoch`, plus `GlobalStop.updatedAt` and named unique index representation differences. |
| `DATABASE_URL=file:<workspace>/prisma/data/japa.db node node_modules/prisma/build/index.js migrate status --schema prisma/schema.prisma` | **Exit 1**; “11 migrations found … Following migrations have not yet been applied” (all 11 listed). |
| `node -e`/temp scripts using `node:sqlite` `DatabaseSync(path, { readOnly: true })` on both DBs | **Exit 0**; `integrity_check: ok`; `foreign_key_check: []`; no `_prisma_migrations`; column/index/FK/DDL dumps; row counts; duplicate `scheduleId` group (n=2); `japa.db` 2 executions/1 schedule/0 ProviderState/GlobalStop; before DB 0 executions/0 schedules/0 ProviderState/GlobalStop and ProviderState lacking breakerProbe columns; before-vs-current schema diff = only those two ProviderState columns. |
| `Get-FileHash` on both DBs (before and after) | **Exit 0**; identical SHA-256 values and mtimes before/after the audit. |
| `node node_modules/typescript/bin/tsc -p apps/server/tsconfig.json --noEmit` | **Exit 0**; no diagnostics. |
| `node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit` | **Exit 0**; no diagnostics. |
| Read-only `Get-Content`/`Select-String` on source/tests/reports | Inspected routes, controllers, services, tests, prior reports; no files modified. |

Not executed (prohibited by the phase): `prisma migrate dev/deploy/resolve`, `prisma db push`, `prisma generate`, seeding, restoring backups, resetting databases, running the HTTP/test suites against the protected DBs, and any production-code/schema edits.

---

## 11. Unverified areas and evidence gaps

1. **Fresh migration replay / fresh clone deploy** was not executed (prohibited). F-01/F-02/F-03 consequences are inferred from migration SQL, schema, `migrate diff`, and file tracking. An isolated copy replay on a non-protected database is the recommended next validation.
2. **Live denied-request runtime behavior** was not re-executed against the protected DB (prohibited). Static review plus the prior 10B_3F/3E/3G test evidence was used; a negative result beyond that is **UNVERIFIED**.
3. **Attribution of the 16:54:13Z `japa.db` write** (which test/manual process created the HTTP7A fixture and the two executions) is **UNVERIFIED**. No source/test referencing `HTTP7A` or the real `japa.db` was found; 10B_3G claims a disposable DB but was written 39 seconds after the write.
4. **Whether `japa.db` is production or a test/dev snapshot** is **UNVERIFIED**; its synthetic `test-admin@phase-p.local`/HTTP7A data suggests test/dev, but the deployment context was not confirmed.
5. **How the DBs were created** (`db push` vs manual DDL vs restore) is **UNVERIFIED**; the absence of `_prisma_migrations` and the `prisma/INSTALL.txt`/`TEST_RESULTS.txt` notes (“No Prisma schema migration is included or required”; “Regenerate Prisma Client from the authoritative root schema”) suggest `db push`/manual schema, but this is not proven.
6. **Generated client provenance** (when/which schema generated `node_modules/.prisma/client`) is **UNVERIFIED**; its content matches the working schema, but the generation command/timestamp was not confirmed.
7. **The exact effect of the `20261001120000` User rebuild under concurrent writers** was not tested; the migration uses the standard Prisma pattern and `PRAGMA` handling, but a real interrupted-run test was not performed.
8. **The 10B_2C “PENDING → RUNNING” and “routes missing roles” findings** appear resolved in the current code/routes based on static inspection, but I did not re-run their tests; the resolution is **static/no-longer-present**, not execution-verified.

---

## 12. Recommended remediation sequence (for a later phase; not executed)

1. **Freeze and protect:** treat `japa.db` and the before backup as evidence; take a new hash-verified backup before any change. Do not restore the before backup into the current schema without the missing-column migration and data reconciliation.
2. **Decide the authoritative `scheduleId` model:** keep non-unique (current schema/code/live DB) and remove the UNIQUE from the migration chain, or revert the application to one-execution-per-schedule if uniqueness is truly required. Given rerun-failed/Run Again requirements, non-unique is the coherent choice.
3. **Add a corrective migration** (new, not an edit to applied history) that: drops the `UNIQUE` on `CampaignExecution.scheduleId` (SQLite table rebuild or equivalent), adds `ProviderState.breakerProbeOwner TEXT` and `breakerProbeEpoch INTEGER NOT NULL DEFAULT 0`, and updates the stale schema comment. Ensure existing rows get defaults (`breakerProbeEpoch` 0, owner NULL).
4. **Reconcile Git tracking:** commit the 5 untracked migration directories (including `20260918000000`) and the schema changes; ensure the tracked chain includes the `20260918` baseline before `20260919`. If history cannot be made linear, create a coherent baseline and re-baseline rather than applying the old chain to existing DBs.
5. **Re-baseline the databases safely:** on a copy, verify the corrected migration chain from zero; then decide whether to restore a backup and apply the corrected chain or use a controlled `db push`/baseline with a recorded `_prisma_migrations`. Never run the current chain as-is against the live DBs. Preserve row counts and verify `integrity_check`/`foreign_key_check`.
6. **Fix the stale test:** update `test-4-5.cjs:93` to assert non-uniqueness (or change the design and all affected tests/migrations together). Align the schema comment and scheduler/`P2002` comments with the final model.
7. **Consider integrity hardening:** add FK constraints/relations for `InFlightRequest`, `RecipientSuppression`, and `RecipientSendClaim` if orphan prevention is required; add DB `CHECK` constraints for status vocabularies or document app-level enforcement explicitly. Clean up `prisma/` debris and the stray `prisma/apps` copy.
8. **Re-validate:** `prisma validate`, `prisma migrate diff` (expect zero substantive drift), `tsc --noEmit` for server/web, an isolated migration replay on a copy, and the authorization/security tests against a non-protected database. Re-baseline hashes/mtimes and update the security evidence.
9. **Independent review and approval** before Phase 10B.5.

---

## Bottom line

The working tree’s schema and application code are coherent and typecheck, and the live `japa.db` reflects the intended non-unique `scheduleId`/rerun behavior. However, the **migration chain, Git tracking, and database history are not coherent**: a fresh migration/checkout would enforce a `scheduleId` UNIQUE that breaks reruns and omit two `ProviderState` columns that the app requires, five migrations (including the campaign baseline) are untracked, neither protected DB has a migration journal, and the before-phase1 backup is missing the two ProviderState columns. The protected `japa.db` also contains synthetic test artifacts and was written after the prior non-mutation evidence, so that evidence is stale for that file. No fixes were applied; this report is the complete Phase 10B.4 deliverable. **Awaiting independent review and approval; Phase 10B.5 not started.**
