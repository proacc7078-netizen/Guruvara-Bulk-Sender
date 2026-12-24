# PHASE 10B.4R.1 — MIGRATION REPAIR PLAN (READ-ONLY)

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.1 — Migration Repair Planning  
**Mode:** READ-ONLY INVESTIGATION  
**Parent audit:** `PHASE_10B_4_MIGRATION_SCHEMA_INTEGRITY_AUDIT.md`  
**Date:** 2026-12-23 (UTC)  
**Status:** Plan only. **No fixes, migrations, schema edits, source edits, DB writes, restores, resets, Git changes, dependency changes, or deployments were executed.** This report is the deliverable. Phase 10B.5 was not started.

---

## Scope, protection rules, and evidence basis

This plan is based on read-only inspection of the current workspace, the eleven migration directories, the Prisma schema, relevant services/controllers/tests, the two protected databases (`japa.db`, `japa-before-phase1-20261210-221225.db`), backup manifests, audit logs, and test harnesses. All database inspections used `node:sqlite` with `readOnly: true` and only `SELECT`/`PRAGMA` queries. No protected database was written, restored, reset, replaced, or deleted. No migration, seed, `db push`, `migrate dev/deploy/resolve`, `prisma generate`, or test that could write to a protected database was run. No Git staging/commit/merge/reset/checkout/branch change was made.

**Strict rules observed:** no source/schema/migration modifications; no DB writes/restores/deletions/replacements; no Git changes; no dependency installation/upgrades; no `.env`/secret/infrastructure changes; no tests against protected databases; no command whose database target was uncertain.

**Evidence limitation:** the exact process/actor behind the 2026-12-23T16:54:13Z `japa.db` write is **not conclusively proven**. Section 2.7 and Appendix A separate strong circumstantial evidence (AuditLog, timestamps, activity backups, test-harness DB targets/mtimes) from unverified attribution. No attribution claim is made beyond what the evidence supports.

---

## 1. Executive summary

The working tree’s Prisma schema and application code are coherent: `CampaignExecution.scheduleId` is nullable/non-unique, `ProviderState.breakerProbeOwner/epoch` exist in the schema and live `japa.db`, and the application’s rerun/rerun-failed workflows rely on multiple executions per schedule. The defects are in the **historical migration chain**, **Git tracking**, and **database migration-history management**, not in the current working-tree schema/code.

The repair should be **append-only and non-destructive**, with two new corrective migrations (or one combined corrective migration), full Git tracking of all eleven existing migrations plus the two new ones, and a controlled baselining procedure for the two protected databases. The historical migrations must not be edited. The live `japa.db` already has the desired end state (non-unique `scheduleId`, `breakerProbeOwner/epoch` present), so the corrective DDL is effectively a no-op for it; the before-phase1 backup lacks only the two `ProviderState` columns and also already has a non-unique `scheduleId`. Therefore the scheduleId rebuild is required for **fresh builds/forked chains**, not for the live `japa.db`; the before backup needs only the additive `ProviderState` columns.

Recommended sequence:

1. Freeze/protect; create new hash-verified backups (do not rely on the existing activity backups as verified live backups).
2. Add two new migrations at the end of the chain: one SQLite table rebuild to remove `UNIQUE` on `CampaignExecution.scheduleId`; one additive migration to add `ProviderState.breakerProbeOwner`/`breakerProbeEpoch`. Do not modify historical files.
3. Track all eleven existing migrations (including the untracked `20260918000000` baseline and the four `20261126/20261130` migrations) plus the two new ones in Git; reconcile the uncommitted `schema.prisma`/schema changes by commit or merge, without rewriting history.
4. Validate the corrected chain from zero on a disposable database, and validate the baselining/`migrate resolve` procedure on disposable copies of both protected databases.
5. Only with explicit approval, a maintenance window, fresh backups, and successful disposable-copy validation, baseline the live databases (or perform a controlled rebuild/replacement as a fallback). Do not run `migrate deploy`/`dev`/`resolve`/`db push`/reset against the protected databases in this phase or without approval.
6. Fix the stale `test-4-5.cjs:93` assertion and the stale `prisma/schema.prisma:148-151` comment after the schema/migration decision is frozen.
7. Continue the evidence investigation for the 16:54:13Z write using application/test/process logs; do not modify the databases to do so.

The two main design constraints are:

- **SQLite cannot drop a UNIQUE constraint with `ALTER TABLE`.** The scheduleId repair requires a table rebuild (new table → copy → verify → drop old → rename → recreate indexes), with explicit handling of foreign keys, `PRAGMA foreign_keys`, indexes, and the transactional/pragma behavior of the migration runner.
- **The two protected databases lack `_prisma_migrations`.** Baselining must not replay the historical chain against existing tables. The viable approach is to record the historical migrations as applied (`migrate resolve --applied`, a later-phase, DB-writing operation) and handle only the actual schema delta (or mark the corrective as applied if the database already has the end state), validated first on disposable copies. A full rebuild/replacement is the fallback, not the first choice.

---

## 2. Exact file-by-file findings

Legend: **CP** = current problem, **PM** = proposed modification, **R** = reason, **SE** = potential side effects, **V** = verification required. No PM is applied in this phase.

| # | Exact file | CP | PM | R | SE | V |
|---|---|---|---|---|---|---|
| 1 | `prisma/schema.prisma:148-151` | Comment says “the unique CampaignExecution.scheduleId row remains the hard idempotency guarantee,” but the field at `:185` is `String?` and non-unique; lines `182-184` say it is no longer unique; reruns create multiple rows. | Replace lines `148-151` with a comment stating that `consumedAt` plus the scheduler’s per-run lookup provide per-cycle idempotency, and that multiple `CampaignExecution` rows per `scheduleId` are intentional; uniqueness is not enforced. | Align documentation with the schema, app, live DB, and corrected migration chain. | None at runtime; avoid implying a unique constraint. | Read the final comment; `prisma validate`; `migrate diff` unchanged. |
| 2 | `test-4-5.cjs:93` | Assertion “5. scheduleId is unique” matches `@unique` on `scheduleId`, which the current schema does not have; the test would fail or give a false signal. `test-5-6.cjs:230-233` correctly asserts non-uniqueness and `consumedAt` idempotency. | Replace check 5 with a check that `scheduleId` is nullable, **not** `@unique`, and has `@@index([scheduleId])`, e.g. a regex for `scheduleId String?` plus absence of `scheduleId … @unique` plus `@@index([scheduleId])`. Align the label with test-5-6. | Keep the static regression suite consistent with the repaired schema/design. | Test-only; no production impact. If the design ever changes to UNIQUE, update this check deliberately. | Run the static test (it reads source only, no DB) after the schema is final; confirm it passes and that test-5-6 still passes. |
| 3 | **New** `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql` (proposed; historical `20260919000000` line `5` must not be edited) | Historical migration declares `"scheduleId" TEXT UNIQUE`; current schema/app/live DB are non-unique; a fresh replay enforces uniqueness and breaks rerun/rerun-failed (P2002; scheduler misclassifies; rerun-failed 500). | Add a new SQLite table-rebuild migration that creates `new_CampaignExecution` with the same columns/FKs/defaults but no UNIQUE on `scheduleId`, copies all rows, verifies counts/checksums, drops/renames, and recreates the four named indexes. See Section 3.1/4. | Remove the constraint without losing data or other constraints; allow multiple executions per schedule. | Forward-only for UNIQUE if duplicates exist; re-adding UNIQUE later requires deduplication. Requires a maintenance window/lock and a verified backup. `PRAGMA foreign_keys`/transaction behavior must be correct. Re-adding a UNIQUE on a DB with duplicates is not possible without dedup. | Disposable-copy replay with duplicate rows; row counts/checksums; `PRAGMA foreign_key_check`/`integrity_check`; index/constraint inspection; app rerun/rerun-failed smoke test; no P2002. |
| 4 | **New** `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql` (proposed; historical `20261126000000` lines `5-17` must not be edited) | Historical `ProviderState` creation omits `breakerProbeOwner`/`breakerProbeEpoch`; schema `:291-292` and `cooldown.service.ts:39,53-69,89-90` require them; a fresh replay creates a table the app cannot query. | Add a new additive migration with `ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeOwner" TEXT;` and `ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeEpoch" INTEGER NOT NULL DEFAULT 0;`. See Section 3.2. | Add the two columns with schema-matching types/nullability/defaults and preserve existing rows. | SQLite appends columns at the end (physical order differs from the live DB; semantically irrelevant). If the columns already exist (japa.db), the plain ALTER errors; baselining must mark the corrective as applied/no-op or use a guarded procedure. The before backup lacks them and gets them safely. | `PRAGMA table_info` types/notnull/default; row values/count unchanged (singleton NULL/0 if present); `prisma validate`; `migrate diff` no ProviderState difference; cooldown/breaker smoke test on a copy. |
| 5 | `prisma/migrations/` (five untracked dirs) + `prisma/schema.prisma` (modified/uncommitted) + `prisma/migrations/migration_lock.toml` | Five migration directories are untracked, including `20260918000000` (campaign/media/message baseline) and all four `20261126/20261130` safety/holder migrations. The Git-tracked chain skips `20260918`, so a fresh checkout/deploy cannot build `CampaignExecution`’s FK target or the later schema. `schema.prisma` and later schema additions are uncommitted. | Track all eleven existing migrations **as-is** (add the five untracked directories; do not edit historical files), plus the two proposed corrective migrations, and `migration_lock.toml`. Reconcile/commit or merge the uncommitted `schema.prisma`/schema changes with the migration history. Use a branch/merge strategy that preserves history and scopes unrelated changes. | Make the committed migration/schema set reproducible and complete; do not rewrite history or modify historical migrations. | Committing/merging is a Git action (prohibited in this phase; planned for approval). Unrelated modified/deleted/untracked files must be scoped/excluded. A missed file leaves the fresh-clone chain broken. | `git ls-files prisma/migrations` shows all 13 (11+2)+lock; `git status` scoped; fresh disposable clone/DB `migrate deploy` from zero; `migrate diff` zero substantive; `prisma validate`; `tsc`. |
| 6 | `apps/server/src/services/cooldown.service.ts:30-42,53-69,89-90`; `apps/server/src/utils/campaignExecution.util.ts:166-174,211-224,635-652`; `apps/server/src/services/campaignScheduler.service.ts:22-25,256-270,304-316`; `apps/server/src/controllers/campaignExecution.controller.ts:147-212,362-424` | These files are correct for the current non-unique schema and the missing ProviderState columns. They are not the defect; the historical migrations are. No code change is recommended. | No source-code change. Keep the `P2002` handler as defensive (it should not trigger after the UNIQUE removal for rerun inserts, but may still handle genuine races). Keep the rerun/rerun-failed logic and the ProviderState column usage. | Avoid unnecessary app changes; the migration/schema repair is the fix. If the `P2002` handler is retained, its comment/logic remains valid for genuine concurrency. | Low. The scheduler’s `P2002` path could still mask a genuine race; that is separate from the UNIQUE defect. | `tsc --noEmit`; isolated rerun/rerun-failed/scheduler tests on disposable copies; `migrate diff`; confirm no new code path depends on UNIQUE. |
| 7 | `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts`; `test-8-1-roles.cjs`; `tests/workerDispatch.test.ts` | These harnesses use disposable temp DBs and guards/protections; they are **not** supported as the writer of the 16:54:13Z `japa.db` write in their current form. `phase7a` creates the HTTP7A fixture names and pause/rerun-failed actions, but uses `os.tmpdir()` and refuses protected/phase-p paths; its mtime (2026-12-21 20:20 local) predates the write, and its exact scenarios (B3 PENDING→PAUSED; B4 COMPLETED/FAILED/SENT→rerun-failed) do not fully match the japa.db sequence (PAUSED execution with FAILED recipients, then rerun-failed). `test-8-1` opens japa.db read-only and uses a temp DB; `workerDispatch` uses a temp DB and a different scenario. | No change required for the repair. If investigation finds a harness/script that can write the real DB, add/keep a protected-path guard, explicit DB-path logging, and activity/audit correlation; do not modify the protected DBs to test. | Preserve safe test isolation and improve traceability for any future real-DB write. | Test-only. A missing/incorrect guard could allow a future test to mutate japa.db; the current guards should be retained/verified. | Re-read the harness DB setup/guards; run the static/read-only checks; if a real-DB-writing harness is found, fix it in a separate approved change and test against a disposable DB only. |
| 8 | `storage/backups/.activity-backup-pending.json`; `storage/backups/backup-20261223T165334624Z-042240.*`; `backup-20261223T165412822Z-11c7d2.*`; `backup-20261223T165418396Z-0f40de.*` | These are evidence of the 16:54Z activity/rerun-failed flow, not verified live backups: manifests are `kind: ACTIVITY`, name the DB `database.sqlite` without a path, have sizes 434,176 / 438,272 / 278,528 and hashes that do not match the current japa.db (`442,368` / `27AB064A…`); the 278,528 size matches `prisma/phasei-5856.db`. The pending file says trigger `campaign-execution-rerun-failed`, `nextEligibleAt` 16:55:18.820Z. | Preserve these files as evidence; do not delete/modify them for the repair. Create fresh, verified full backups of each protected DB before any live repair/baseline, with the DB path/hash/size in the manifest; test-restore to a disposable copy. | Distinguish evidence from recoverable backups; avoid restoring an unverified/incorrect backup. | Deleting/overwriting evidence would destroy the only record of the write/backup sequence. A fresh backup must be consistent (app stopped or SQLite online backup). | Hash/manifest verification; test-restore to disposable copy; `integrity_check`/`foreign_key_check`/row counts; record the backup-to-DB mapping. |
| 9 | Optional: cosmetic `migrate diff` items (named unique indexes vs autoindexes; `updatedAt` default vs `@updatedAt`) | `prisma migrate diff` shows representation-only differences for `CampaignSchedule.campaignId`, `Media.messageId`, `GlobalStop.updatedAt`, and `ProviderState.updatedAt`. Not functional defects. | Defer unless a full schema normalization is approved; if approved, a separate cosmetic migration can normalize index names/defaults, but it is not required for the two defects. | Keep the repair focused; avoid unnecessary table rebuilds/default changes. | Cosmetic migrations add risk/churn for no functional gain. | `migrate diff` before/after; confirm no data/constraint changes; `prisma validate`. |

### 2.7 Evidence investigation: the 2026-12-23T16:54:13Z `japa.db` write

**What is directly evidenced (read-only):**

- `AuditLog` in `japa.db` has exactly two entries, both at 2026-12-23T16:54:13Z, with `actorEmail: null`:
  - `EXECUTION_PAUSE` at `16:54:13.261Z` for execution `cmy0dhbz8001wm29elhaliz4d` (campaign `cmy0dhbyv001sm29epu12f9ch`), metadata `{campaignId, executionId, status:"PAUSED"}`.
  - `EXECUTION_RERUN_FAILED` at `16:54:13.283Z` for execution `cmy0dhc0p0022m29el1p8j9u8` (same campaign).
- Row timestamps in `japa.db`:
  - Campaign `HTTP7A Campaign 14` created `16:54:13.207Z`; schedule `cmy0dhbz1001um29eljejn1w7` created `16:54:13.214Z`; execution 1 created `16:54:13.220Z` (updated `.254Z`, paused); execution 2 created `16:54:13.274Z`.
  - Recipients `HTTP7A Recipient 14/15` created `.227Z`/`.240Z`; execution 1 recipients FAILED at `.233Z`/`.246Z`; execution 2 recipients PENDING at `.276Z`.
  - The user `test-admin@phase-p.local` existed earlier (created 2026-11-30, updated 2026-12-01), so it was not created by this write.
- Activity backups around the write:
  - `backup-20261223T165334624Z-042240` at `16:53:34.624Z`, `kind: ACTIVITY`, DB size `434,176`, sha256 `5d096cea…`.
  - `backup-20261223T165412822Z-11c7d2` at `16:54:12.822Z`, `kind: ACTIVITY`, DB size `438,272`, sha256 `27250a3d…`.
  - `backup-20261223T165418396Z-0f40de` at `16:54:18.396Z`, `kind: ACTIVITY`, DB size `278,528`, sha256 `0df8919a…`.
  - `.activity-backup-pending.json`: `{"pending":true,"nextEligibleAt":1798044918820,"trigger":"campaign-execution-rerun-failed"}` (16:55:18.820Z).
  - The manifests do **not** record the database path, only `database.sqlite` name/size/hash. The 16:54:12 backup is 4,096 bytes smaller than the current `japa.db` (442,368), which is circumstantially consistent with it being the pre-write DB; the 16:54:18 backup’s 278,528 size matches `prisma/phasei-5856.db`, so not all three backups are of `japa.db`.
- Test harnesses and DB targets:
  - `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts` creates exactly the HTTP7A fixture names and performs pause/rerun-failed scenarios. It uses a temp DB in `os.tmpdir()` (`phase7a-http-e2e-<pid>-<date>.db`), runs `prisma db push` on it, and refuses protected/phase-p paths. Its mtime is 2026-12-21 20:20 local (14:50Z), before the write. Its B3/B4 scenarios (PENDING→PAUSED; COMPLETED/FAILED/SENT→rerun-failed) are not an exact match to the japa.db sequence (PAUSED execution with FAILED recipients, then rerun-failed), though the fixture names/actions strongly resemble it.
  - `test-8-1-roles.cjs` uses a disposable temp DB and opens `prisma/data/japa.db` **read-only**; it is not supported as the writer.
  - `tests/workerDispatch.test.ts` uses a temp DB and `prisma db push` on it; its scenario (campaign `c`, message `m`, recipient `r`, RUNNING execution, no HTTP7A names, no pause/rerun-failed) does not match the japa.db data/actions. Its mtime is 2026-12-23 22:21:13 local (16:51:13Z), just before the write, and the 10B_3G report was written at 16:54:52Z; the timing overlaps the full-suite window, but the scenario does not match.
  - `apps/server/vitest.setup.ts` deletes `DATABASE_URL` before each test file; individual tests set their own temp URLs. The root `package.json` has no test script; the server workspace has its own test scripts/config. No log file covers 2026-12-23 16:54Z (the only `*.log` files are from 2026-11-30).
- The 10B_3G report (written 16:54:52Z) claims “no protected DB” change, 39 seconds after the `japa.db` mtime (16:54:13Z). The 10B_2A/2C reports recorded `japa.db` at 401,408 bytes; the current file is 442,368 bytes. Those “untouched” claims are stale for `japa.db`.

**What is supported vs not supported:**

- **Supported:** an application-level flow that created the HTTP7A campaign/schedule/execution, paused execution 1, and ran rerun-failed to create execution 2 wrote/updated `japa.db` at 16:54:13Z; the app’s activity-backup mechanism was triggered by the rerun-failed action; the audit entries have no actor email; the current phase7a/workerDispatch/test-8-1 harnesses in their current form use temp DBs and/or read-only access, so they are not proven writers.
- **Not supported / UNVERIFIED:** the exact process (current phase7a test version, an older/manual/test variant, a manual API call, or another harness), the authenticated actor (actorEmail is null; mocked auth would produce null), and whether the 16:54:18 backup is of `japa.db` or another DB. The 16:54:12 backup’s size/hash is suggestive but the manifest lacks the DB path. No claim of a specific test/actor is made.

**Recommended evidence follow-up (read-only, later phase):** collect application/server logs around 16:54:13Z, test-run logs/CI artifacts, shell/process history if available, the exact test invocation that produced the activity backups, and the backup service’s DB-path configuration. Correlate the backup manifest’s DB path/hash with a fresh `japa.db` backup. Do not modify the DBs to obtain this evidence.

---

## 3. Proposed corrective migration SQL or pseudocode

Proposed filenames (timestamps must be after `20261130000001` and collision-free; verify before use):

- `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql`
- `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql`

They can be combined into one migration, but separate files are preferred for independent verification/rollback and because the before backup needs only the second.

### 3.1 scheduleId table rebuild (SQLite-safe)

The current/live `CampaignExecution` DDL (from `japa.db`, and identical in the before backup) is:

```sql
CREATE TABLE "CampaignExecution" (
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
```

The historical migration adds `UNIQUE` to `scheduleId`; the live/before DDL shows it is absent. The rebuild below removes any UNIQUE and recreates the four named indexes:

```sql
-- Run with foreign_keys OFF and outside the migration runner's transaction if the
-- runner wraps migrations in a transaction (PRAGMA foreign_keys is a no-op inside
-- a transaction). Verify the runner behavior on a disposable copy first.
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

-- REQUIRED pre-drop verification (same transaction/manual step):
--   SELECT COUNT(*) FROM CampaignExecution;
--   SELECT COUNT(*) FROM new_CampaignExecution;
--   aggregate checksums (counts, SUM(LENGTH(id)), SUM(LENGTH(campaignId)),
--   SUM(LENGTH(scheduleId)), SUM(LENGTH(status)), etc.) must match.
--   If they do not match, ROLLBACK and stop; do not drop the old table.

DROP TABLE "CampaignExecution";
ALTER TABLE "new_CampaignExecution" RENAME TO "CampaignExecution";

CREATE INDEX "CampaignExecution_campaignId_idx" ON "CampaignExecution"("campaignId");
CREATE INDEX "CampaignExecution_scheduleId_idx" ON "CampaignExecution"("scheduleId");
CREATE INDEX "CampaignExecution_status_idx" ON "CampaignExecution"("status");
CREATE INDEX "CampaignExecution_scheduledAt_idx" ON "CampaignExecution"("scheduledAt");

COMMIT;

PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;
```

Notes and exact caveats:

- **No `UNIQUE` on `scheduleId`** in `new_CampaignExecution`. The four named indexes are recreated; the old UNIQUE autoindex disappears with the old table.
- **Column order/types/defaults** match the live DDL (including `allowRepeat` before `attemptCount`, holds after `updatedAt`, `messageBody TEXT NOT NULL`, `updatedAt` no default). This matters for `PRAGMA table_info`/physical fidelity; Prisma itself uses named columns, but matching the live DDL avoids surprises.
- **Foreign keys/actions** are copied exactly: `campaignId → Campaign(id) ON DELETE RESTRICT ON UPDATE CASCADE`; `scheduleId → CampaignSchedule(id) ON DELETE SET NULL ON UPDATE CASCADE`. The child `CampaignExecutionRecipient(executionId) → CampaignExecution(id) ON DELETE CASCADE` is not altered; its rows reference preserved execution IDs. Verify `PRAGMA foreign_key_list('CampaignExecutionRecipient')` and `foreign_key_check` after the rebuild.
- **`PRAGMA foreign_keys`**: SQLite does not allow changing it inside a transaction. If the Prisma migration runner wraps the migration in a transaction, the `PRAGMA foreign_keys=OFF` may not take effect. The plan must verify the runner behavior; if it wraps, use a custom runner/manual execution with the pragma outside the transaction, or the runner’s supported table-rebuild mechanism. Do not assume the pragma works. After the rebuild, set `foreign_keys=ON` and run `foreign_key_check`.
- **`DROP TABLE`/`RENAME` with FKs off**: the child table’s FK target name remains `CampaignExecution`, which is the new table after the rename; IDs are preserved, so `foreign_key_check` should pass. If the app writes during the rebuild, it could create orphan/new child rows; stop the app/worker/scheduler and ensure no active transactions.
- **Rowid/implicit changes**: the new table gets new rowids. The app uses TEXT CUIDs and composite text keys; no code should rely on `CampaignExecution.rowid`/`last_insert_rowid`. Verify with a grep/read; if such reliance exists, address it before the rebuild.
- **Triggers/views**: none are defined in the schema/migrations. Before the rebuild, query `sqlite_master` for triggers/views referencing `CampaignExecution`; if any exist, recreate them against the new table (none expected).
- **Transaction/atomicity**: if the runner supports a transaction, the DDL/DML is atomic and a failure rolls back. If it does not, the pre-migration backup is the rollback. The plan must test both on a disposable copy.
- **Data-loss/deployment risks**: explicit column list and count/checksum verification prevent silent drops; a missing/extra column fails the copy; a NULL in a NOT NULL column fails; a crash after `DROP` before `RENAME` is recoverable only via the backup (or transaction rollback). The rebuild locks/writes the table; schedule a maintenance window, stop writers, and set a busy timeout. For large tables, the copy time/lock scales with rows; there is no online dual-write in this simple SQLite rebuild. The UNIQUE removal is forward-only if duplicates exist; re-adding UNIQUE later requires deduplication and would conflict with rerun semantics.
- **Fresh vs live**: on a fresh DB from the historical chain, the UNIQUE exists and duplicates cannot exist yet; the rebuild removes it so the app can create reruns. On `japa.db`, the table is already non-unique and has duplicate `scheduleId`s; a rebuild is unnecessary for correctness but can be run on a copy to prove data preservation. On the before backup, the table is already non-unique and has 0 executions; the rebuild is unnecessary.

### 3.2 ProviderState corrective migration (SQLite-safe)

Current schema (lines `275-301`):

```prisma
model ProviderState {
  id            String   @id @default("singleton")
  provider      String   @default("openwa")
  cooldownReason        String?
  cooldownExpiresAt     DateTime?
  cooldownRetryAfterSeconds Int?
  breakerState              String   @default("closed")
  breakerConsecutiveFailures Int     @default(0)
  breakerOpenedAt           DateTime?
  breakerRecoveryProbeAt    DateTime?
  breakerProbeOwner         String?
  breakerProbeEpoch         Int      @default(0)
  providerAuthFailed        Boolean   @default(false)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}
```

Historical migration (`20261126000000` lines `5-17`) creates the table without `breakerProbeOwner`/`breakerProbeEpoch`; `20261130000000` adds `providerAuthFailed`. Proposed new migration:

```sql
ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeOwner" TEXT;
ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeEpoch" INTEGER NOT NULL DEFAULT 0;
```

Type/nullability/defaults mapping:

| Prisma | SQLite | Nullability | Default | Existing rows |
|---|---|---|---|---|
| `breakerProbeOwner String?` | `TEXT` | nullable | none | `NULL` |
| `breakerProbeEpoch Int @default(0)` | `INTEGER NOT NULL DEFAULT 0` | non-null | `0` | `0` |

- SQLite supports adding a NOT NULL column with a constant default (`0`), and the existing singleton row (if any) is filled with `NULL`/`0`. The historical migration inserted a singleton row without these columns; the ALTER fills it. If the table is empty, the next insert/upset supplies the defaults.
- `cooldown.service.ts` upserts/creates with `breakerProbeEpoch` and reads `breakerProbeOwner`/`breakerProbeEpoch`; the defaults are compatible (`0`, `NULL`). `breakerProbeOwner` is nullable in the schema and code (only set on probe ownership); `breakerProbeEpoch` is non-null with default `0`.
- **Column order:** SQLite appends the new columns at the end, while the live `japa.db` DDL has them before `providerAuthFailed`. Column order is semantically irrelevant for Prisma/named queries and `SELECT *` consumers should use names. If exact physical order is a hard requirement, a table rebuild would be needed; it is not recommended for this two-column additive fix.
- **Already-present columns:** on `japa.db` the columns already exist, so the plain ALTER would fail with “duplicate column name.” The baselining procedure must pre-check `PRAGMA table_info('ProviderState')` and mark the corrective migration as applied/no-op for that database, or run a guarded equivalent. The before backup lacks the columns and should run the ALTER. A fresh chain includes the columns in the corrected history, so the ALTER is not needed there if the new migration is the only source; the plan should use the new migration consistently for fresh builds and the pre-flight/mark-applied path for existing DBs.
- **`updatedAt` default drift:** the historical `ProviderState.updatedAt` has `DEFAULT CURRENT_TIMESTAMP`, while the live/before DDL has `updatedAt DATETIME NOT NULL` (no default) and the schema uses `@updatedAt`. This is the cosmetic/default drift noted in the prior audit; it is not part of this repair. Do not change it unless a separate normalization is approved.
- **Verification:** `PRAGMA table_info('ProviderState')` shows the two columns with the correct types/notnull/default; row count/values unchanged except the new NULL/0; `PRAGMA index_list` unchanged; `prisma validate`; `migrate diff` from the corrected chain to the schema shows no ProviderState difference; cooldown/breaker smoke test on a disposable copy (upsert/read/probe epoch behavior); `integrity_check`/`foreign_key_check`.

### 3.3 Migration naming, ordering, and checksums

- New timestamps: `20261223000000` and `20261223010000` (after `20261130000001`). Verify no collision with existing/future migrations; Prisma orders by filename/timestamp.
- Freeze the final file content before baselining/resolving: Prisma stores checksums; editing a resolved/recorded migration causes `migrate status` drift/modification errors. If content changes after validation, re-run the disposable validation and update the baseline record.
- The historical `20260919000000` (UNIQUE) and `20261126000000` (missing columns) remain on disk unmodified. The new migrations are the corrective delta. A fresh DB from the full chain (11 + 2) ends at the current schema plus the corrected constraints/columns. A DB built from the historical chain and then the new migrations also ends correct; a DB already at the current end state (japa.db) needs the corrective recorded/applied-no-op, not rerun DDL.

---

## 4. SQLite table-rebuild procedure and dependency analysis

### 4.1 Why a rebuild is required

SQLite’s `ALTER TABLE` supports adding/dropping columns (modern versions) and renaming, but not dropping a named UNIQUE constraint/inline UNIQUE. The `UNIQUE` on `CampaignExecution.scheduleId` from `20260919000000:5` can only be removed by rebuilding the table (or a schema-level workaround that is not supported/durable). Prisma’s SQLite migrations use the create-new/copy/drop/rename pattern for such changes.

### 4.2 Exact procedure (for a later approved execution; not run now)

Pre-checks (on a disposable copy first):

1. Stop/avoid writers: API/worker/scheduler/backup jobs; verify no active transactions (`PRAGMA journal_mode`, `PRAGMA locking_mode` as appropriate; no long transactions). Set a busy timeout.
2. Record a fresh backup and the pre-change fingerprint: `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `PRAGMA table_info('CampaignExecution')`, `PRAGMA index_list('CampaignExecution')`, `PRAGMA foreign_key_list('CampaignExecution')`, `PRAGMA foreign_key_list('CampaignExecutionRecipient')`, row count, and aggregate checksums; list triggers/views referencing `CampaignExecution`.
3. Confirm the migration runner’s transaction/`PRAGMA foreign_keys` behavior. If it wraps in a transaction, either use a custom runner that executes `PRAGMA foreign_keys=OFF` outside the transaction or follow the runner’s documented table-rebuild support. Do not assume the pragma applies inside a transaction.
4. Create `new_CampaignExecution` with the exact DDL in Section 3.1 (no UNIQUE; same FKs/defaults/types).
5. Copy with the explicit column list; run pre-drop count/checksum comparisons.
6. If verification passes: `DROP TABLE "CampaignExecution"`; `ALTER TABLE "new_CampaignExecution" RENAME TO "CampaignExecution"`; recreate the four indexes. (If any index/trigger/view reference exists, handle it per the pre-check; none expected.)
7. `COMMIT` (if transactional); `PRAGMA foreign_keys=ON`; `PRAGMA foreign_key_check`; `PRAGMA integrity_check`; verify `table_info`, `index_list` (four named indexes, no UNIQUE autoindex on scheduleId), `foreign_key_list`, row counts/checksums, and a sample/aggregate comparison.
8. App smoke tests on the copy: create a new execution with the same `scheduleId` as an existing row (must succeed), rerun-failed (must create a PENDING execution with only FAILED recipients), pause/resume, scheduler idempotency (consumedAt), and cooldown/breaker if applicable. Confirm no `P2002` on the rerun/rerun-failed inserts.
9. Only after the copy passes, repeat with the live DB during an approved maintenance window, with a fresh backup and the app stopped.

Post-change rollback/recovery: if the rebuild fails before `DROP`, the transaction/old table is intact (rollback). If it fails after `DROP` without a transaction, restore the fresh backup. Do not attempt to re-add UNIQUE on a database with duplicate `scheduleId` rows; deduplication would be required and would conflict with the rerun model. Treat the UNIQUE removal as forward-only.

### 4.3 Dependency analysis

- **Parents/children:** `CampaignExecution.campaignId → Campaign(id)` (RESTRICT/CASCADE); `CampaignExecution.scheduleId → CampaignSchedule.id` (SET NULL/CASCADE). Child `CampaignExecutionRecipient(executionId) → CampaignExecution.id` (CASCADE); `CampaignExecutionRecipient.recipientId → Recipient.id` (RESTRICT). The rebuild preserves `CampaignExecution.id` values, so child rows remain valid; `CampaignExecutionRecipient` does not need rebuilding. `Campaign`/`CampaignSchedule`/`Recipient` are not rebuilt.
- **Indexes:** the four `CampaignExecution` indexes are recreated by name. The UNIQUE autoindex is intentionally dropped. Any index on the child/table columns used by queries must be preserved; the schema defines only those four for `CampaignExecution`.
- **Constraints:** PK, NOT NULL, defaults, FK actions copied. The `id` PK and the composite child PK are unchanged in meaning. No CHECK constraints exist on `CampaignExecution` (statuses are app-level), so none are lost.
- **Triggers/views:** none in the schema/migrations; pre-check anyway.
- **Application dependencies:** the worker/scheduler/controller query `CampaignExecution` by `id`, `campaignId`, `scheduleId`, `status`, `scheduledAt`, hold fields, etc. The rebuild preserves all columns/rows and removes only the UNIQUE; queries/indexes remain valid. The app’s Prisma client expects the non-unique schema, which matches the new table. The old DB with UNIQUE was compatible with the client, so there is no app rollback requirement for the constraint change; the risk is downtime/lock/data movement.
- **Migration ordering:** the rebuild must be after `20261130000001` so the full current column set (`allowRepeat`, holds, `providerAuthFailed` for ProviderState) exists. If applied earlier, the new table would omit later-added columns or the copy would fail. The ProviderState corrective must be after `20261126000000`/`20261130000000` so `ProviderState` exists.
- **Other migrations:** none modify `CampaignExecution` after `20261130000000` (holds) / `20261130000001` (recipient execution columns). The rebuild is therefore the last schema-changing step for this table (apart from future migrations). If future migrations add columns to `CampaignExecution`, they must be applied after this rebuild; the plan should note the ordering constraint.

### 4.4 Data-loss and deployment risks

- **Data loss:** mitigated by the explicit column list, pre-drop count/checksum verification, transactional rollback where supported, and a fresh verified backup. Residual risks: a crash after `DROP` without a transaction; a column mapping/type affinity issue; an unlisted trigger/view/index; app writes during the rebuild; large-table lock/time. Mitigate with the maintenance window, backup, pre/post checks, and copy testing.
- **Deployment:** the migration rewrites the table and briefly changes its name; the app must not query it during the window. SQLite’s single writer means the migration and app writes contend; stop the app/worker/scheduler or use a maintenance window. The Prisma client may cache the schema? It queries by name/columns; the rename restores the name, so after the migration the app is compatible. If the app is mid-request during the rename, it may get “no such table”/lock errors; the maintenance window/retry logic is the mitigation.
- **Rollback asymmetry:** the ProviderState ADD COLUMN is additive and safe to leave; the UNIQUE removal is forward-only if duplicates exist. The baselining journal writes are reversible only via a restore/approved `migrate resolve` correction, not by blindly deleting `_prisma_migrations`.

---

## 5. Complete migration sequence

### 5.1 Existing eleven (intended order; do not modify historical files)

| # | Directory | Git status | Purpose | Depends on | Notes |
|---|---|---|---|---|---|
| 1 | `20260912190343_recipient_schema_update` | Tracked | Create `User`/`Recipient`/`Tag`/`RecipientTag`, uniques/indexes | — | Base |
| 2 | `20260918000000_create_media_message_campaign_tables` | **Untracked** | Create `Media`/`Message`/`Campaign`/`CampaignSchedule`/`CampaignRecipient`, FKs/indexes | 1 (for FK references/types; technically independent tables but ordering is intended) | **Must be tracked; prerequisite for 3** |
| 3 | `20260919000000_execution_foundation` | Tracked | Create `CampaignExecution` (with `scheduleId UNIQUE`) and `CampaignExecutionRecipient`; indexes/FKs | 2 (`CampaignSchedule` exists for the schedule FK) | Historical UNIQUE; do not edit; superseded by new #12 |
| 4 | `20260920000000_scheduler_consumption` | Tracked | Add `CampaignSchedule.consumedAt/lastAttemptAt/lastError` | 2 (`CampaignSchedule`) | Additive |
| 5 | `20260920000100_security_admin_hardening` | Tracked | Add `User.lastLoginAt`; create `LoginAttempt`/`AuditLog` + indexes | 1 (`User`) | Additive |
| 6 | `20260930000000_user_roles` | Tracked | Add `User.role` NOT NULL DEFAULT 'ADMIN' CHECK ADMIN/PRO | 1 (`User`) | Additive CHECK |
| 7 | `20261001120000_user_profile` | Tracked | Rebuild `User` (displayName/assignment/avatarMediaId/FK/unique/index) | 1, 6 (`User`/role), `Media` (2) for avatar FK | Data-preserving rebuild; only destructive-form migration |
| 8 | `20261126000000_provider_state` | **Untracked** | Create `ProviderState` + singleton; **lacks probe columns** | — (new table) | Historical missing columns; do not edit; superseded by new #13 |
| 9 | `20261126010000_delivery_safety` | **Untracked** | Create `GlobalStop`+insert, `InFlightRequest`+indexes, `RecipientSuppression`, add `CampaignExecution.allowRepeat`, create `RecipientSendClaim` | 3 (`CampaignExecution`), 2 (`CampaignSchedule` not needed here) | Additive/new tables |
| 10 | `20261130000000_add_missing_phase_c_columns` | **Untracked** | Add `ProviderState.providerAuthFailed`, `CampaignExecution.holdReason/holdAt/holdActorId` | 8 (`ProviderState`), 3/9 (`CampaignExecution`) | Additive |
| 11 | `20261130000001_add_missing_recipient_execution_columns` | **Untracked** | Add `Recipient.lastMessageAt`; add `CampaignExecutionRecipient` columns + 3 indexes | 1 (`Recipient`), 3 (`CampaignExecutionRecipient`) | Additive/indexes |

### 5.2 Proposed two new corrective migrations (append after #11)

| # | Directory (proposed) | Purpose | Depends on | Notes |
|---|---|---|---|---|
| 12 | `20261223000000_remove_execution_schedule_id_unique` | Table rebuild removing `UNIQUE` on `CampaignExecution.scheduleId`; recreates indexes | 11 (full `CampaignExecution` columns; `CampaignSchedule`/`Campaign` for FKs) | Forward-only if duplicates exist; verify on copies |
| 13 | `20261223010000_add_provider_state_probe_columns` | Add `ProviderState.breakerProbeOwner`/`breakerProbeEpoch` | 10 (`ProviderState` exists; `providerAuthFailed` present) | Additive; mark applied/no-op on japa.db if columns already exist |

Corrected full chain for a fresh build: #1–#13. For the live `japa.db`: #1–#11 are not replayed; baselining/resolve records them, and #12/#13 are satisfied/no-op (the DB already has the non-unique scheduleId and the probe columns). For the before backup: #1–#11 are not replayed; baselining/resolve records them, and #13 (or its two ALTER statements) is run for the missing ProviderState columns; #12 is unnecessary (already non-unique, 0 executions). The historical #3/#8/#10 remain in the chain for fresh builds and are not edited.

### 5.3 Dependencies and conflicts

- #2 must precede #3 (FK target `CampaignSchedule`); #4/#5/#6/#7 depend on #1/#2 as noted; #9 depends on #3 (`CampaignExecution.allowRepeat`) and creates new tables; #10 depends on #8 (`ProviderState`) and #3/#9 (`CampaignExecution`); #11 depends on #1/#3. The new #12 depends on the full #11 `CampaignExecution` shape; #13 depends on #10 `ProviderState`.
- **Git-history conflict:** the tracked set omits #2 and #8–#11, so a fresh clone’s chain is non-contiguous (`#1 → #3` with no `CampaignSchedule` baseline, then `ALTER TABLE CampaignSchedule` fails). The intended complete chain is #1–#11 + #12–#13. The fix is tracking/merging the missing directories and adding the new migrations, not editing historical files.
- **Schema/migration conflict:** the working schema is ahead of the tracked schema (ProviderState/GlobalStop/etc., holds, allowRepeat). The corrective migrations plus committing the schema reconcile this. The historical #3/#8 defects remain in the historical files but are superseded for fresh builds by #12/#13; the live DBs are already at the corrected end state (except the before backup’s two columns).

---

## 6. Git tracking reconciliation plan

Current state (read-only): `prisma/schema.prisma` modified; five migration directories untracked (`20260918000000`, `20261126000000`, `20261126010000`, `20261130000000`, `20261130000001`); `migration_lock.toml` tracked; six older migration SQL files tracked. The tracked chain is `20260912 → 20260919 → 20260920000000 → 20260920000100 → 20260930 → 20261001`, skipping `20260918` and the `20261126/30` migrations.

Planned reconciliation (not executed):

1. **Add the five untracked migration directories as-is** (no content edits) to Git, plus the two proposed corrective migrations and `migration_lock.toml` (already tracked). Verify with `git ls-files prisma/migrations` that all 13 migration directories (11+2) plus the lock are tracked.
2. **Do not modify historical migration files.** The corrective changes are new files at the end. If a historical file is found to be corrupt/incorrect, that is a separate decision (re-baseline/forward-fix), not an edit in this plan.
3. **Reconcile `prisma/schema.prisma` and any related schema changes** by commit or merge. The working schema is the source of truth for the current non-unique scheduleId/ProviderState columns. Use the branch strategy that preserves history:
   - If `recovery-final` is the integration branch: commit the migration/schema changes there with a clear message, scoped to the repair (avoid unrelated modified/deleted/untracked files).
   - If `canonical`/`openwa-fix` is mainline: merge the recovery branch or cherry-pick the specific migration/schema files, preserving history; do not rewrite/rebase existing history. Coordinate with the owning branch to avoid duplicate/conflicting migration timestamps.
   - The exact branch/merge strategy is an unresolved decision (Section 10); the plan requires owner/independent review before any Git action.
4. **Scope the commit/merge:** only the migration directories, `migration_lock.toml` if needed, `prisma/schema.prisma` (if the repair requires it; it already matches the desired schema), and the two new corrective migrations. Leave unrelated test harnesses, scratch files, backup archives, `prisma/phasei-5856.db`, `test-phase-l.db-journal`, `prisma/apps`, and schema backups out of the repair commit (or handle them in a separate cleanup/ignore task). Verify `.gitignore` does not ignore the migration directories (it ignores `prisma/data/`, not migrations).
5. **Verify reproducibility:** from a clean disposable clone/worktree, `git ls-files prisma/migrations`, `prisma validate`, `prisma migrate diff --from-migrations ... --to-schema ...` (expect zero substantive differences after #12/#13; cosmetic differences may remain and are out of scope), and an empty disposable DB `migrate deploy` from zero (this is allowed only on a disposable DB, not the protected ones). Confirm `migrate status` shows all 13 applied on the disposable DB. Do not run these against the protected DBs.
6. **No Git staging/commit/merge/reset/checkout/branch change in this phase.** The plan records the commands/strategy for a later approved phase.

---

## 7. Database baselining strategy

Both protected databases lack `_prisma_migrations`; `prisma migrate status` against `japa.db` exits 1 and reports all 11 migrations unapplied. Neither database is disposable. The historical chain is not a faithful description of either live schema: #3 has a UNIQUE that the live tables lack, and #8 lacks the two ProviderState columns (the live `japa.db` has them; the before backup does not). Replaying #1–#11 against the existing tables would fail/duplicate/recreate and is prohibited.

### 7.1 Options compared

| Option | Description | Pros | Cons/risks | Suitability |
|---|---|---|---|---|
| A. Rebuild/replace from corrected chain | Create a new DB from #1–#13 (or a corrected baseline) and copy/reconcile data into it; replace the live DB only with approval | Clean history; exact corrected schema; no journal inaccuracy | Data copy/transform, downtime, backup/restore risk, app compatibility; not a replay against existing tables; large-data cost | Fallback / small or disposable data; not first choice for live japa.db without a data-migration plan |
| B. Record historical migrations as applied, then handle only the actual delta (`migrate resolve --applied` + corrective run/no-op) | Stop app; back up; `migrate resolve --applied` for #1–#11 in order; for #12/#13, run the corrective only if the pre-flight shows the missing/extra constraint, otherwise resolve as applied (or use a guarded no-op); verify | No replay; preserves data; brings the DB under journal management; relatively low risk if validated on copies | `migrate resolve` writes `_prisma_migrations` (DB write, later phase only); journal describes the current state, not a literal historical replay (especially #3/#8); requires correct migration names/checksums and app stop; a wrong entry needs correction/restore | **Recommended for both live DBs**, after disposable-copy validation and fresh backups, with the caveats below |
| C. `prisma db push`/schema sync | Push the Prisma schema to the existing DB | May align schema quickly | Does not create reliable migration history; can alter/drop data/constraints; not a baselining; risk of data loss | **Not recommended** for baselining |
| D. New baseline migration + resolve historical | Create a baseline migration representing the current state; resolve historical migrations as applied; handle the corrective | Explicit baseline; can document the current state | Prisma 5.22 has no single “baseline” command; a full-schema baseline would fail on existing tables; needs a no-op/marker or resolve approach; similar journal-accuracy caveats to B | Variant of B; useful if a formal baseline artifact is required, but adds a migration/checksum to maintain |

**Recommended:** Option B for both protected databases, with the following database-specific handling:

- **`japa.db` (current schema; non-unique scheduleId; breakerProbeOwner/epoch present; test/admin data):** Pre-flight confirms the desired end state. Do not run #12 (no UNIQUE to remove; a rebuild would be redundant) and do not run the #13 ALTERs (columns already exist). Record #1–#11 as applied, and record #12/#13 as applied/no-op (or use a guarded no-op) so `migrate status` reports all applied and `migrate diff` shows no substantive drift. The journal is a “current-state baseline,” not a literal replay; document this in the baselining record. The test data (HTTP7A/test-admin/2 executions) is preserved; decide separately whether this is the authoritative/dev/test DB (see risks).
- **`japa-before-phase1-...db` (older snapshot; non-unique scheduleId; missing breakerProbeOwner/epoch; 0 executions/schedules/campaigns/messages; 1 user/9 recipients/22 login attempts/301 audit logs; 0 ProviderState/GlobalStop):** Pre-flight confirms only the two ProviderState columns are missing (schema diff showed no other column/index differences vs the current schema). Run the #13 ALTERs (or the two ADD COLUMN statements) on a copy first; they are additive and safe. Record #1–#11 as applied and #13 as applied (after running it); #12 is unnecessary (no UNIQUE, no executions). Verify data preservation (counts/checksums) and schema equality. Do not restore this snapshot over `japa.db`; it is an older/evidence snapshot with a different dataset.
- **Both:** stop the API/worker/scheduler/backup jobs; ensure no writes/active transactions; create a fresh hash-verified backup with the DB path/hash/size; test-restore the backup to a disposable copy; run the pre-flight; perform the resolve/alter on the live DB only after the disposable copy passes and with explicit approval; post-verify `migrate status` (exit 0/all applied), `migrate diff` (zero substantive), `integrity_check`, `foreign_key_check`, row counts/checksums, and app smoke tests. Do not run `migrate deploy`/`dev`/`db push`/reset against the protected DBs. If the journal cannot be made accurate/validated, fall back to Option A (controlled rebuild/replacement) as a separate decision.

**Why not replay:** the historical chain contains the UNIQUE and omits the ProviderState columns; replaying it against existing tables would fail (tables/columns exist), recreate constraints the live schema does not have, or leave the database inconsistent. Baselining records the current state and applies only the real delta.

**Exact later-phase sequence (not executed):** (1) stop writers; (2) fresh backup + verify + test-restore to disposable; (3) disposable empty-chain test (#1–#13) and disposable baseline/resolve test on copies; (4) pre-flight the live DB (`PRAGMA table_info`, `migrate diff`, counts/checksums, integrity/FK); (5) `prisma migrate resolve --applied` for #1–#11 (and #12/#13 as appropriate) with the correct schema/migration paths; (6) run #13 ALTERs only if the pre-flight shows missing columns (before DB); for japa.db, resolve #12/#13 as applied/no-op; (7) post-verify and smoke test; (8) only if all passes, consider the live swap/replacement (Option A) as a separate decision. The exact `migrate resolve` commands depend on the final migration paths/checksums and are recorded in the approved execution runbook, not here.

---

## 8. Disposable-database verification plan

All tests run on disposable copies/temp DBs, never the protected DBs. Create copies with a read-only source and hash-verify; use a temp directory outside the protected tree (or a clearly disposable `tmp/` path), and clean up afterward.

1. **Empty-chain test (corrected #1–#13):**
   - Create an empty temp SQLite DB; apply the full corrected chain (`migrate deploy` on the disposable DB only).
   - Verify `prisma validate`; `migrate diff` from the chain to `prisma/schema.prisma` (expect zero substantive differences; note cosmetic index/default differences); `PRAGMA integrity_check` ok; `foreign_key_check` empty; `table_info`/indexes/FKs for `CampaignExecution` (no UNIQUE, four indexes, FKs/actions) and `ProviderState` (both columns, types/defaults); singleton rows for ProviderState/GlobalStop (if seeded).
   - Run the app smoke tests on this empty/seed DB: create campaign/schedule/execution; pause; rerun-failed; verify two executions with the same `scheduleId`, the rerun has only FAILED recipients, no P2002; scheduler idempotency (consumedAt; one execution per scheduled cycle, reruns allowed); cooldown/breaker reads/upsert with the new columns.
2. **Rebuild data-preservation test:**
   - Copy `japa.db` to a disposable file; run the #12 rebuild on the copy. Verify row counts/checksums for `CampaignExecution` (including the two rows with the same `scheduleId`), `CampaignExecutionRecipient`, `Campaign`, `CampaignSchedule`, and all other tables; the duplicate `scheduleId` rows remain; no UNIQUE on `scheduleId`; the four indexes exist; FKs/actions preserved; `foreign_key_check`/`integrity_check` clean; app rerun/rerun-failed smoke tests pass.
   - Copy the before backup to a disposable file; run the #13 ALTERs (or the two ADD COLUMN statements). Verify the two ProviderState columns with correct types/defaults, existing data (1 user/9 recipients/22 login attempts/301 audit logs) preserved, 0 ProviderState rows remains 0 (or a singleton can be upserted with defaults), and app cooldown/breaker smoke test passes.
   - Test the #12 rebuild on a disposable DB built from the historical chain (#1–#11, with UNIQUE) and no duplicates: verify the rebuild removes UNIQUE and preserves rows; then verify the app can insert a second execution with the same `scheduleId` (the intended post-repair behavior).
3. **Baseline/resolve test on copies:**
   - On copies of both protected DBs, perform the later-phase baselining sequence (stop/backup are simulated on the copies; no protected writes): pre-flight, `migrate resolve --applied` for #1–#11, #12/#13 handling as specified, then `migrate status` (exit 0/all applied), `migrate diff` (zero substantive), `integrity_check`/`foreign_key_check`, row counts/checksums vs the pre-change copy, and app smoke tests.
   - Test the japa.db case where #12/#13 are already satisfied: verify the resolve/no-op path does not error and the schema is unchanged except the journal.
   - Test the before-DB case where #13 must run: verify the ALTERs succeed on the copy, data is preserved, and the schema matches the corrected chain.
4. **Failure/rollback tests:**
   - Interrupt the rebuild/baseline on a copy (e.g., kill after `DROP`/before `RENAME`, or simulate a checksum mismatch) and verify the documented recovery: transaction rollback if supported, otherwise restore the pre-change backup and re-run; verify `integrity_check`/`foreign_key_check`/data counts.
   - Test a pre-existing-columns case (japa.db copy) to confirm the corrective is marked applied/no-op rather than erroring.
   - Test a disk-full/lock/contention scenario if feasible on a copy, and document the recovery.
5. **Acceptance criteria:**
   - `prisma validate` exit 0; `migrate diff` zero substantive differences (or documented cosmetic residuals); `migrate status` exit 0/all applied on the disposable corrected/baseline DB.
   - `PRAGMA integrity_check` = ok; `PRAGMA foreign_key_check` empty.
   - Row counts/checksums equal the pre-change copy for all tables (or an explicitly documented, approved data-migration delta).
   - The two `CampaignExecution` rows with the same `scheduleId` remain; a new execution with that `scheduleId` can be created; rerun-failed creates a PENDING execution with only FAILED recipients; no P2002.
   - `ProviderState` has `breakerProbeOwner` (nullable TEXT) and `breakerProbeEpoch` (INTEGER NOT NULL DEFAULT 0) with correct values/defaults; cooldown/breaker smoke test passes.
   - No protected DB was read/written in a way that changed it; the originals’ hashes/mtimes remain as recorded (read-only inspections).
6. **Only after all disposable checks pass**, proceed to the live baselining/repair under Gate 3 with fresh backups, a maintenance window, and independent review.

---

## 9. Backup, rollback and recovery strategy

- **Fresh backups before any live change:** use the application’s backup service or a SQLite-consistent backup (online backup/API) with the app/worker/scheduler/backup jobs stopped or quiesced. The manifest should include the DB path, file name, size, sha256, and a valid SQLite header; verify the archive hash and test-restore to a disposable copy. The existing `storage/backups` ACTIVITY manifests are not sufficient as verified live backups: they lack the DB path, the current japa.db hash/size does not match them, and one size matches `prisma/phasei-5856.db`. Treat them as evidence, not the recovery point.
- **Rollback matrix:**
  - **#12 scheduleId rebuild:** if it fails before `DROP`, rollback/restore the old table (or the transaction). If it fails after `DROP` without a transaction, restore the fresh backup. The UNIQUE removal is forward-only if duplicates exist; do **not** attempt to re-add UNIQUE on `japa.db` (duplicates exist) without deduplication. Keep the pre-change backup and a documented dedup/rollback decision for any future need.
  - **#13 ProviderState ALTERs:** additive; rollback would require dropping the columns (a rebuild, since SQLite may not support `DROP COLUMN` in all versions) or restoring the backup. They are expected by the app, so a rollback should not be needed; if they cause issues, restore the backup and re-run with a corrected migration, not a hand-edited historical file.
  - **Baselining/`migrate resolve`:** if the journal is wrong or the DB state is unexpected, restore the pre-baselining backup and re-baseline with the corrected procedure; do not manually delete/alter `_prisma_migrations` on the live DB without approval. `migrate resolve` corrections (if approved) are the preferred in-place fix; a restore is the fallback.
  - **App rollback:** the schema change is additive/non-unique and matches the current app; an app rollback is low-risk, but stop/start the worker/scheduler and rerun smoke tests. If a previous app version assumed the historical UNIQUE, it would not be compatible with the corrected schema; the current app is the authoritative non-unique version.
- **Recovery:** restore the verified backup to a disposable path, run `integrity_check`/`foreign_key_check`/row counts/checksums, compare to the pre-change state, and only then replace/restore to the live path with explicit approval. Do not restore the before-phase1 snapshot into the current schema without the #13 migration and data reconciliation; do not delete/replace the protected DBs without approval.
- **Maintenance/locks:** stop API/worker/scheduler/backup; ensure no active transactions; set a busy timeout; monitor `PRAGMA database_list`/`wal`/journal sidecars; after the migration, restart, run smoke tests, and monitor logs/errors. If the app must stay online, the simple SQLite rebuild is not zero-downtime; plan a maintenance window or a separate shadow-table/switch design (out of scope, higher risk).
- **Approval gates:** no backup/restore/repair/baseline on the protected DBs without Gate 3 approval and a fresh verified backup.

---

## 10. Risks and unresolved decisions

1. **Attribution of the 16:54:13Z write (UNVERIFIED):** strong evidence of an app-level HTTP7A create/pause/rerun-failed flow and activity backups (AuditLog at `.261`/`.283`, row timestamps, `.activity-backup-pending.json` trigger `campaign-execution-rerun-failed`, backups at 16:53:34/16:54:12/16:54:18), but the exact process/actor is not proven. The current `phase7a` test uses a temp DB/guards and its mtime predates the write; its scenarios are not an exact match; `test-8-1` is read-only on japa.db with a temp DB; `workerDispatch` uses a temp DB and a different scenario. The manifests lack the DB path; the 16:54:18 backup size matches `prisma/phasei-5856.db`; the 16:54:12 backup is 4,096 bytes smaller than the current japa.db (suggestive only). Follow-up: app/test/process logs, the backup service’s DB-path config, and the exact invocation. Do not claim a specific test/actor.
2. **Journal accuracy (UNVERIFIED/decision):** `migrate resolve --applied` records the current state, not a literal historical replay, especially for #3 (UNIQUE absent) and #8 (columns present in japa.db, absent in the before DB). Decide whether this is acceptable (recommended, documented) or whether a formal baseline/rebuild is required. The journal must not be treated as proof that the historical DDL ran.
3. **Branch/merge strategy (UNRESOLVED):** recovery-final vs canonical/openwa-fix; whether to commit the 5 migrations + schema on the recovery branch or merge/cherry-pick. The current git status has 40 modified/1 deleted/112 untracked; scoping the commit and avoiding unrelated changes requires owner input. Do not rewrite history.
4. **Prisma runner transaction/`foreign_keys` behavior (UNVERIFIED):** if the runner wraps migrations in a transaction, `PRAGMA foreign_keys=OFF` may not apply; the rebuild needs a verified runner/custom execution. Test on a disposable copy with both ON/OFF scenarios and with the actual runner.
5. **Forward-only UNIQUE / rollback (DECISION RECOMMENDED):** keep non-unique (current schema/app/live DB). Re-adding UNIQUE would break reruns and is impossible on `japa.db` without deduplication. Treat #12 as forward-only; document the dedup policy if a rollback is ever requested.
6. **Data volume/lock/downtime (RISK):** the rebuild copies all rows and locks the table; for large production tables, the maintenance window/lock and backup size/time are significant. The simple rebuild has no online dual-write. If the live DB is large/hot, evaluate a shadow-table/switch or a controlled replacement; this is a separate design/approval.
7. **Cosmetic `migrate diff` residuals (DECISION):** named unique indexes vs autoindexes and `updatedAt` default vs `@updatedAt` differences. Not required; defer unless a normalization is approved. Including them adds rebuild/default-change risk.
8. **Separate hardening (OUT OF SCOPE/DECISION):** `InFlightRequest`/`RecipientSuppression`/`RecipientSendClaim` lack FK constraints/relations; status vocabularies are app-only except `User.role`; `prisma/` debris (`phasei-5856.db`, `test-phase-l.db-journal`, `prisma/apps` copy, schema backups). These are not blockers for the two defects but should be tracked for a later hardening/cleanup phase.
9. **japa.db role/state (UNRESOLVED):** it contains test/admin/HTTP7A data and was written at 16:54:13Z; it may be a dev/test snapshot or the active DB. Confirm the authoritative DB and whether the test data should be cleaned/rotated (separate approved operation; do not modify now). The before backup is an older snapshot with a different dataset and missing two columns; do not restore it over japa.db without reconciliation.
10. **Backup provenance/completeness (UNVERIFIED):** the existing activity backups are not verified live backups (no DB path, size/hash mismatches, one matches phasei-5856.db). Fresh backups must be created/verified before any live operation; the backup service’s consistency/retention should be reviewed.
11. **Test/comment changes (LOW/PROPOSED):** `test-4-5.cjs:93` and the schema comment are stale; fixing them is low-risk but should be coordinated with the final schema/migration decision and the test suite. Do not change the design to UNIQUE just to satisfy the stale test.
12. **Historical migration integrity (CONFIRMED):** the tracked chain omits #2/#8–#11; a fresh clone cannot build the schema. The repair must track/merge them; this is a repository/release-process issue independent of the SQL.

---

## 11. Explicit list of commands not executed

This phase performed only read-only inspections and wrote this deliverable (plus temporary scripts under `C:\Users\DELL\AppData\Local\Temp\kilo`, outside the workspace). The following were **not** executed:

- `prisma migrate dev`, `prisma migrate deploy`, `prisma migrate resolve`, `prisma migrate reset`, `prisma db push`, `prisma db seed`, `prisma generate`, `prisma migrate diff --exit-code` against a protected DB (the prior phase’s read-only `validate`/`migrate diff`/`migrate status`/read-only queries are cited as evidence; no repair/baseline command was run here).
- Any `ALTER TABLE ... ADD/DROP/RENAME`, `CREATE/DROP TABLE`, `INSERT/UPDATE/DELETE`, or `PRAGMA` write against `prisma/data/japa.db` or the before backup. Only read-only `SELECT`/`PRAGMA`/file reads were used.
- Any database backup/restore/replacement/deletion of the protected DBs; any use of the existing activity backups as a restore point.
- Any test that could write to the protected DBs (including the full vitest suite, HTTP E2E, rerun/worker tests, or `test-8-1` against japa.db); no test execution in this phase.
- Any Git staging/commit/merge/rebase/reset/checkout/branch/switch/clean; any history rewrite.
- Any source/schema/migration file modification or creation (the two corrective migrations are proposed only).
- Any dependency installation/upgrade, `.env`/secret change, infrastructure/deployment change, or package script change.
- Any command with an uncertain database target; per the protection rules, such commands were not run.

---

## 12. Final recommendation and approval gates

**Recommendation:** Adopt the append-only repair plan: two new corrective migrations (scheduleId table rebuild; ProviderState additive columns), full Git tracking/merge of all 11 existing migrations plus the 2 new ones without editing historical files, disposable-copy validation of the corrected chain and the baseline/resolve procedure, and a controlled live baselining (Option B) with fresh verified backups and a maintenance window. Keep `scheduleId` non-unique (it matches the schema/app/live DB and rerun requirements). Treat the scheduleId rebuild as required for fresh builds and optional/redundant for `japa.db` (already non-unique); run the ProviderState ALTERs only where the columns are missing (before backup) and mark them applied/no-op on `japa.db`. Do not run any migration/baseline command against the protected DBs without explicit approval. Fix the stale test/comment after the schema/migration decision is frozen. Continue the read-only evidence investigation for the 16:54:13Z write; do not claim attribution or modify the DBs.

**Approval gates:**

- **Gate 1 — Plan approval:** independent review of this report, the two proposed SQL migrations, the migration sequence/Git plan, and the baselining approach. No implementation.
- **Gate 2 — Disposable-copy validation:** execute the empty-chain test, rebuild/ALTER tests, baseline/resolve tests, failure/rollback tests, and acceptance criteria on disposable copies only. Independent verification of `migrate status`/`migrate diff`/integrity/FK/counts/checksums and app smoke tests.
- **Gate 3 — Live baselining/repair approval:** fresh verified backups, app/worker/scheduler quiesce, maintenance window, explicit owner approval, and the chosen approach (B recommended; A fallback). Execute on one database at a time, with post-verification and a rollback plan. Do not proceed to the second DB until the first is verified.
- **Gate 4 — Post-change verification/independent review:** confirm `migrate status`/diff, schema/constraints/indexes, data checksums, app smoke tests (rerun/rerun-failed/scheduler/cooldown-breaker), logs/errors, and the updated Git tracking; then independent review and approval before Phase 10B.5.

**Stop condition:** this report is complete; no recommendation has been implemented. Phase 10B.5 has not started. Await independent review and explicit approval.

---

## Appendix A — Evidence references and 16:54:13Z timeline

**Key file references:**

- `prisma/schema.prisma:148-151` (stale comment), `:179-221` (`CampaignExecution`), `:185` (`scheduleId String?`), `:206` (relation), `:217-220` (indexes), `:275-301` (`ProviderState`), `:291-292` (`breakerProbeOwner/epoch`), `:297` (`providerAuthFailed`).
- `prisma/migrations/20260919000000_execution_foundation/migration.sql:1-23` (CampaignExecution with `scheduleId TEXT UNIQUE`), `:26-50` (CampaignExecutionRecipient/indexes).
- `prisma/migrations/20261126000000_provider_state/migration.sql:5-21` (ProviderState without probe columns; singleton insert).
- `prisma/migrations/20261126010000_delivery_safety/migration.sql:6-48` (GlobalStop/InFlightRequest/RecipientSuppression/allowRepeat/RecipientSendClaim).
- `prisma/migrations/20261130000000_add_missing_phase_c_columns/migration.sql:7,11-13` (providerAuthFailed/holds).
- `prisma/migrations/20261130000001_add_missing_recipient_execution_columns/migration.sql:8,14-54` (lastMessageAt/execution recipient columns/indexes).
- `prisma/migrations/20260918000000_create_media_message_campaign_tables/migration.sql` (untracked baseline).
- `apps/server/src/services/cooldown.service.ts:30-42,53-69,89-90` (ProviderState upsert/read/reset with probe fields).
- `apps/server/src/utils/campaignExecution.util.ts:166-174,211-224,635-652` (reuse/create/rerun-failed; non-unique assumption).
- `apps/server/src/services/campaignScheduler.service.ts:22-25,256-270,304-316` (non-unique comment/P2002/reconcile).
- `apps/server/src/controllers/campaignExecution.controller.ts:147-212,362-424` (Run Again/Rerun Failed).
- `test-4-5.cjs:93` (stale unique assertion); `test-5-6.cjs:230-233` (correct non-unique/consumedAt assertions).
- `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts:32-43,150-259,260-369` (temp DB/guard; HTTP7A fixtures; pause/rerun-failed scenarios).
- `test-8-1-roles.cjs:15-58` (temp DB; japa.db read-only).
- `tests/workerDispatch.test.ts:11-55` (temp DB; different scenario).
- `apps/server/vitest.setup.ts:1-5` (clears DATABASE_URL per test file).
- `storage/backups/.activity-backup-pending.json` (trigger `campaign-execution-rerun-failed`, nextEligibleAt 16:55:18.820Z).
- `storage/backups/backup-20261223T165334624Z-042240.tar.gz.manifest.json` (16:53:34.624Z, ACTIVITY, 434,176, sha256 5d096cea…).
- `storage/backups/backup-20261223T165412822Z-11c7d2.tar.gz.manifest.json` (16:54:12.822Z, ACTIVITY, 438,272, sha256 27250a3d…).
- `storage/backups/backup-20261223T165418396Z-0f40de.tar.gz.manifest.json` (16:54:18.396Z, ACTIVITY, 278,528, sha256 0df8919a…; size matches `prisma/phasei-5856.db`).
- `PHASE_10B_2A_RECOVERY_SOURCE_REVIEW.md:44-48`; `PHASE_10B_2C_CONTROLLED_CONSOLIDATION.md:41` (prior 401,408/364,544 sizes/untouched claims); `PHASE_10B_3F_HTTP_AUTHORIZATION_COMPLETION.md:17`; `PHASE_10B_3G_WORKER_STARTUP_INTEGRATION_TESTS.md:17` (no-change claims; 10B_3G written 16:54:52Z).

**Timeline (UTC, from read-only DB/manifest evidence):**

| Time | Event |
|---|---|
| 16:53:34.624 | ACTIVITY backup #1 (434,176; sha256 5d096cea…) |
| 16:54:12.822 | ACTIVITY backup #2 (438,272; sha256 27250a3d…) — 4,096 bytes below current japa.db (suggestive pre-write) |
| 16:54:13.207 | Campaign `HTTP7A Campaign 14` created |
| 16:54:13.214 | CampaignSchedule `cmy0dhbz1001um29eljejn1w7` created |
| 16:54:13.220 | Execution 1 created; recipients 14/15 created `.227`/`.240`; recipients FAILED `.233`/`.246` |
| 16:54:13.254 | Execution 1 updated (PAUSED) |
| 16:54:13.261 | Audit `EXECUTION_PAUSE` (actorEmail null) |
| 16:54:13.274 | Execution 2 (rerun-failed) created; recipients PENDING `.276` |
| 16:54:13.283 | Audit `EXECUTION_RERUN_FAILED` (actorEmail null) |
| 16:54:18.396 | ACTIVITY backup #3 (278,528; sha256 0df8919a…; size matches `prisma/phasei-5856.db`) |
| 16:55:18.820 | Pending activity backup `nextEligibleAt` (trigger rerun-failed) |
| current | `japa.db` 442,368 / sha256 27AB064A… (two executions share the scheduleId; 0 ProviderState/GlobalStop rows; no `_prisma_migrations`) |

**Interpretation:** the write is an application-level HTTP7A create/pause/rerun-failed sequence on `japa.db`, corroborated by the AuditLog and row timestamps and by the app’s activity-backup trigger. The exact process/actor is not proven; the current phase7a/workerDispatch/test-8-1 harnesses are not supported as writers in their current form (temp DBs/read-only/different scenarios/mtimes). The backup manifests do not label the DB path, and one backup size matches a different file, so backup-to-japa.db mapping is circumstantial. No attribution claim is made.
