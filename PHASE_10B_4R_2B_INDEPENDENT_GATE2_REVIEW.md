# PHASE 10B.4R.2B — INDEPENDENT GATE 2 REVIEW

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.2B — independent Gate 2 review and HTTP7A harness defect confirmation  
**Date:** 2026-12-23 (UTC)  
**Status:** Independent review complete; awaiting reviewer approval. No Phase 10B.5 started. No restore, baseline, migration, source, schema, config, dependency, or Git change made during this review.

## Scope and safety

This review independently checked:

- the two corrective migrations and disposable-copy evidence from Gate 2;
- migration journal state, schema, indexes, foreign keys, row counts, checksums, and rollback behavior;
- the application test evidence claimed by `PHASE_10B_4R_2_GATE2_DISPOSABLE_VALIDATION.md`;
- the `phase7a-e2e.http.test.ts` isolation defect and its relationship to the unintended `prisma/data/japa.db` write;
- protected and disposable database fingerprints before/after the review.

Hard constraints observed: read-only protected-DB inspection, no test execution, no application writes, no restore/replace, no source/schema/migration/config changes, no dependency or `.env`/secret changes, no Git changes. Protected DB hashes were re-verified unchanged at the end.

Bottom line: the corrective migration and disposable-copy safety evidence is strong and independently reproduced. The HTTP7A HTTP E2E harness is not isolated and can write the protected `japa.db`; its 7/7 result is not clean-room evidence. Overall Gate 2 is a **conditional pass**: migration/DB safety passes, but application test evidence is not fully established because of the HTTP harness defect and missing raw logs.

## 1. Independent findings

### FIND-01 — HTTP7A HTTP E2E harness is not isolated; confirmed high-severity test/evidence defect

`apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts` constructs its temp DB URL at lines 30–45 and assigns `process.env.DATABASE_URL` at line 45, but its static imports are hoisted above that assignment. In particular, line 94 imports the global singleton `prisma` from `../../config/db`, and `config/db.ts:3` constructs `new PrismaClient()` at module load using whatever `DATABASE_URL` exists then.

Consequences:

- The global singleton is created before line 45, so it points at the repository default (`.env` -> `file:./data/japa.db`), not the temp DB.
- The test’s path guard at lines 35–43 checks the intended temp path, not the singleton’s actual datasource. It therefore passes while all controller/service writes go to the protected DB.
- `resetDatabase()` at lines 148–162 uses that singleton. It deletes campaigns, executions, recipients, audits, provider state, and related rows from the protected DB. It does not delete `Message`.
- `makeCampaignWithExecution()` at lines 179–236 creates one `Message` per test. B1–B7 therefore accumulate seven orphaned or newly referenced messages instead of each test starting clean.
- The unused `PrismaClient` import at line 26 shows the intended explicit client was not wired up. The comment at lines 28–29 is misleading: it says the singleton is forced before import, which static imports prevent.
- The comment at lines 254–255 is also misleading: it claims the imported singleton points at the temp DB because `DATABASE_URL` was set before import.

The defect is confirmed by source inspection and by the observed protected-DB change. The 17:39 incident is consistent with this harness: the last test B7 leaves one Campaign 14 with two executions, two recipients, four child rows, and two audits; each of B1–B7 contributes one message, producing the seven new messages. `resetDatabase()` deletes the old Campaign 14 metadata but not its message, which matches the observed replacement of the old fixture with a new fixture while one old message remains unreferenced.

Severity: high for test isolation and evidence integrity. It is not a production schema defect. The production application is not affected merely by this test file, but the test cannot be used as clean-room evidence until repaired.

### FIND-02 — Corrective migrations #12 and #13 are correctly implemented and validated on disposable copies

- `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql` rebuilds `CampaignExecution` without UNIQUE on `scheduleId`, preserves rows, foreign keys, defaults, and the four named indexes, and includes an explicit transaction/`foreign_key_check` path.
- `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql` adds `breakerProbeOwner TEXT` and `breakerProbeEpoch INTEGER NOT NULL DEFAULT 0` to `ProviderState`.
- The empty full chain applies 13/13 migrations; `migrate status` reports up to date; integrity/FK checks are clean.
- A historical copy with the old UNIQUE and a duplicate-schedule fixture accepts a second execution with the same `scheduleId` after #12 and preserves its child row.
- A copy of the modified `japa.db` baselined through #11/#13 and rebuilt with #12 preserves all 18 table counts/checksums, the duplicate `scheduleId` n=2, and all four child rows; `migrate diff` against the schema is empty.
- A copy of the protected before-phase1 DB with #13 preserves all 17 non-ProviderState tables and adds the two probe columns.
- A deliberate failure before `DROP TABLE` leaves the old UNIQUE, the original execution/child rows, no `new_CampaignExecution`, and an unfinished migration row; rollback is intact.

This is the strongest evidence in the review. The residual concerns are runner-level transaction/`foreign_keys` behavior and the live baselining/no-op path, not the disposable-copy results.

### FIND-03 — `japa-copy.db` is not a pristine pre-test copy; provenance is ambiguous

`japa-copy.db` has 13 migrations, including #12/#13, and its mtime is `2026-12-23T17:34:42.135Z`, before the 17:39 incident. Its data matches the 17:39 backup and the restore candidate, and it contains the old Campaign 14 fixture. However, because it already contains #12/#13 and was baselined for validation, it is a baselined validation copy, not a pristine pre-test database. The Gate 2 report’s “pre-test data copy” wording is accurate only for its logical data before baselining, not for the file’s creation state.

This matters because there is no separate clean pre-test snapshot. The 17:39 backup is the best pre-write snapshot but also contains the old Campaign 14 fixture. Restoring it would reintroduce the old fixture and omit the seven new messages/new fixture. The current modified `japa.db` is the incident artifact, not a clean recovery point.

### FIND-04 — Application test evidence is partial and not fully independent

The claimed counts match static `it(` counts exactly:

| Suite | Claimed | Static count | Explicit temp client? | Assessment |
|---|---:|---:|---|---|
| `campaignExecution.rerun.test.ts` | 11/11 | 11 | Yes, line 141 | Claimed result plausible; no raw log retained |
| `phase7a-e2e.service.test.ts` | 23/23 | 23 | Yes, line 265; explicit client passed to worker/scheduler and global-stop calls | Claimed result plausible; no raw log retained |
| `phase7a-e2e.http.test.ts` | 7/7 | 7 | No; global singleton at line 94 | 7/7 is not clean-room evidence; defect confirmed |
| `phase7b-circuit-breaker.test.ts` | 12/12 | 12 | Yes, line 147 | Claimed result plausible; no raw log retained |
| `phase8a-provider-auth-recovery.test.ts` | 12/12 | 12 | Yes, line 102 | Claimed result plausible; no raw log retained |

No raw application test logs were found for these Gate 2 runs. `vitest-output.txt` is not Gate 2 output. A search found only old `p7b_out*.txt` failure artifacts. The Gate 2 report’s claim of 11/11, 23/23, 7/7, 12/12, and 12/12 is therefore accepted as reported and statically consistent, but not independently re-executed or log-verified.

Additional evidence-quality issues:

- `apps/server/vitest.setup.ts:1–5` deletes `DATABASE_URL` in `beforeEach` but its comment says “before each test file.” That is inaccurate and is not a fix for the HTTP singleton hoisting.
- `phase7a-e2e.service.test.ts` imports `globalStop.service`, which also imports the global singleton, but its global-stop calls pass the explicit `prisma` at lines 697/712. That is acceptable for those calls, but the singleton is still constructed at module load; future code paths that omit the explicit client could write to the default DB.
- `campaignScheduler.service.ts:107` has a default `singletonPrisma`. The service test passes an explicit client, but the HTTP test does not invoke the scheduler. Any future route/operation that relies on the default would inherit the same leak.
- The Gate 2 report’s Appendix A helper names (`inspect-db.mjs`, etc.) are stale. The actual helpers include `seed-test.mjs`, `test-insert-copy.mjs`, `check-rollback.mjs`, `table-checksum.mjs`, `check-journal.mjs`, `provider-smoke.mjs`, `diff-tables.mjs`, and `make-restore-candidate.mjs`.

### FIND-05 — Protected DB safety was preserved during this review, but the modified DB remains an unresolved artifact

At the start and end of this review:

- `prisma/data/japa.db` SHA-256 remained `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`, size `442,368`, mtime `2026-12-23T17:39:12.327Z`.
- `prisma/data/japa-before-phase1-20261210-221225.db` SHA-256 remained `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A`, size `364,544`.

No restore, replacement, reset, seed, or migration was performed. The modified `japa.db` remains the incident artifact. The before-phase1 DB remains untouched and is not a full recovery point.

### FIND-06 — The prior repair plan’s “no change required” recommendation for the HTTP harness is superseded

`PHASE_10B_4R_1_MIGRATION_REPAIR_PLAN.md` row 7 states the HTTP harness “does not require change” for the repair. Independent review contradicts that: the harness has a real singleton/hoisting isolation defect and can write the protected DB. This finding supersedes that recommendation. The migration repair itself is unaffected, but the HTTP harness must be repaired and re-run before its 7/7 result is treated as evidence.

## 2. Migration-by-migration review

### 2.1 Historical migrations #1–#11

The historical chain includes:

- `20260919000000_execution_foundation/migration.sql` with `scheduleId TEXT UNIQUE`;
- `20261126000000_provider_state/migration.sql` without `breakerProbeOwner`/`breakerProbeEpoch`;
- the later migrations that create the current tables and indexes.

These historical files must not be edited. A fresh replay from #1 through #13 was exercised on an empty temp DB and succeeded 13/13. A historical-first-11 copy with the old UNIQUE was used for the duplicate-insert and rollback tests. The current schema’s non-unique `scheduleId` and two ProviderState probe columns are intentional and match the corrected end state.

### 2.2 Migration #12 — remove `CampaignExecution.scheduleId` UNIQUE

Path: `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql`.

Behavior reviewed:

- Creates `new_CampaignExecution` with the same columns, types, defaults, foreign keys, and constraints, but no UNIQUE on `scheduleId`.
- Copies all rows, verifies counts/checksums conceptually, drops/renames the old table, and recreates the four named non-unique indexes plus the primary-key autoindex.
- Uses `PRAGMA foreign_keys = OFF` outside the explicit `BEGIN`, `BEGIN`/`COMMIT`, then `PRAGMA foreign_keys = ON` and `foreign_key_check`.
- Intended outcome: multiple executions may share a `scheduleId`; reruns and rerun-failed operations no longer raise `P2002` on the schedule constraint.

Disposable evidence:

- Empty chain: 13/13 applied; no UNIQUE; four named indexes; PK autoindex; integrity/FK clean.
- Historical duplicate fixture: old UNIQUE rejected a second insert; after #12/#13 the duplicate insert succeeded; the first execution’s child row remained; four non-unique indexes plus PK autoindex.
- `japa-copy.db`: baselined through #11/#13 and rebuilt with #12; 18-table counts/checksums matched the original; duplicate n=2 and four child rows preserved; `migrate diff` empty.
- `rollback-pre.db`: a deliberately failing copy of #12 with a nonexistent column before `DROP TABLE` failed with `P3018`; old UNIQUE and one execution/one child remained; no `new_CampaignExecution`; unfinished migration row had no `finished_at`.

Residual risk: Prisma’s runner may wrap migrations in a transaction, in which case `PRAGMA foreign_keys = OFF` outside that transaction may not apply as intended. Disposable copies applied successfully and preserved children, but the exact runner wrapping is not statically proven. Live `japa.db` already has the non-unique schema, so #12 is effectively a no-op there and must be baselined/applied as such rather than blindly rebuilt.

### 2.3 Migration #13 — add ProviderState probe columns

Path: `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql`.

Behavior reviewed:

- `ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeOwner" TEXT;`
- `ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeEpoch" INTEGER NOT NULL DEFAULT 0;`
- SQLite appends columns physically after `updatedAt`; Prisma reports no schema difference because column order is semantically irrelevant.
- Existing rows should receive `NULL`/`0`; the disposable historical singleton smoke confirmed writable/readable `breakerProbeOwner`/`breakerProbeEpoch` and correct defaults.

Disposable evidence:

- `empty.db`: 13/13; both columns exist with expected types/defaults; no business rows except seeds; integrity/FK clean.
- `before-copy.db`: protected before-phase1 data preserved for all 17 non-ProviderState tables; ProviderState 0 rows; both columns present; `migrate status` up to date; `migrate diff` empty.
- `historical.db`/rollback post: probe columns present and usable on an existing singleton row.
- Residual risk: if the columns already exist, a plain `ALTER TABLE` errors; live `japa.db` already has them, so live baselining must mark #13 as applied/no-op rather than re-run the ALTER. This is a baselining procedure issue, not a migration defect for a database that needs it.

### 2.4 Migration matrix

| Migration | Purpose | Disposable evidence | Result |
|---|---|---|---|
| #1–#11 historical | Original schema/UNIQUE/ProviderState without probes | Empty 13/13 replay; historical first-11 copy | Correctly historical; must not edit |
| #12 | Remove UNIQUE, rebuild `CampaignExecution` | Empty, historical duplicate, `japa-copy`, rollback failure | Correct; data/children/FKs preserved; runner risk noted |
| #13 | Add probe columns | Empty, before-copy, historical singleton | Correct; additive; existing-row smoke passed |
| Full chain | Reproduce corrected schema | Empty DB, 13/13, status up to date, diff clean | PASS |

## 3. Test evidence assessment

The Gate 2 application smoke results are plausible and statically consistent, but the review did not execute the tests because the task forbids test execution against uncertain/protected targets. The HTTP suite is disqualified as clean-room evidence by FIND-01. The other four suites use explicit temp clients and are structurally sound, subject to the residual singleton concerns in FIND-04.

Evidence gaps:

- No raw logs for 11/11, 23/23, 7/7, 12/12, or 12/12.
- No retained ProviderState smoke output; only `provider-smoke.mjs` and the `historical.db` mtime correlation (`17:37:54Z` helper creation, `17:38:00Z` final DB mtime) and final `NULL/0` values.
- The Gate 2 report’s Appendix helper names do not match the actual helper files.
- The HTTP suite’s 7/7 result is contaminated by the protected-DB write and cannot be used to prove isolation.

Recommended evidence treatment:

- Treat migration/DB results as independently verified.
- Treat the four non-HTTP suite results as reported and statically consistent, not re-executed.
- Treat the HTTP 7/7 as invalid for isolation until the harness is repaired.
- Record missing raw logs as a closure condition, not as a migration failure.

## 4. HTTP7A isolation defect confirmation

### 4.1 Mechanism

1. Static imports in `phase7a-e2e.http.test.ts` are hoisted. `../../config/db` is imported at line 94, before the `process.env.DATABASE_URL = databaseUrl` assignment at line 45 executes.
2. `config/db.ts:3` constructs the global singleton at module load with the default `.env` URL (`file:./data/japa.db`).
3. The test’s temp URL and path guard are therefore only intended-path checks. The singleton’s actual datasource is the protected DB.
4. `resetDatabase()` and all `makeCampaignWithExecution()`/`prisma.*` operations use the protected singleton.
5. `beforeAll` runs `prisma db push` in a child process with the temp URL, but that does not reconfigure the already-constructed app singleton.
6. Each test creates one campaign, one execution, one schedule, two recipients (or more), and one message. B1–B7 therefore create seven messages. `resetDatabase()` does not delete `Message`, so messages accumulate and old message rows remain orphaned.
7. `resetDatabase()` does delete campaigns/executions/recipients/audits, which is why the old Campaign 14 metadata disappears and the B7 fixture remains.

### 4.2 Observed incident correlation

- Before: old Campaign 14 fixture, 1317 messages, two executions, four child rows, two audits, 28 login attempts, one user, two tags.
- After: new Campaign 14 fixture, 1324 messages, two executions, four child rows, two audits, same non-message counts.
- The seven new messages are the seven HTTP7A test messages; one is referenced by the new Campaign 14/executions, six are orphaned; the old fixture message remains unreferenced.
- The current DB has the corrective schema end state but no `_prisma_migrations` journal, so it is a modified artifact, not a cleanly baselined DB.

The exact writer/process is still not proven, but the harness mechanism and the data shape strongly align with the HTTP7A E2E run. The report should retain “consistent/likely,” not a proven attribution.

### 4.3 Why the existing guard is insufficient

The guard at lines 35–43 verifies the intended `databasePath` is under `tmpdir()` and not protected. It does not inspect the actual datasource used by the imported singleton. A correct guard must assert the client’s actual datasource URL/path and fail before any write if it is not the temp path.

## 5. Exact proposed test-harness repair

### 5.1 Design principles

1. Construct one explicit `PrismaClient` with the temp `DATABASE_URL` before any app module imports the global singleton.
2. Inject that explicit client into every relevant route/controller/service path, or replace the global singleton export for the test via a hoisted `vi.mock`.
3. Assert the actual datasource path, not the intended path, before any write.
4. Clean `Message` (and any media/orphans) per test.
5. Verify the protected DB hash before and after; fail the test if it changed.
6. Disconnect the explicit client and remove temp DB/WAL/SHM/journal sidecars in `afterAll`.
7. Remove misleading comments and unused imports.

### 5.2 Immediate test-only correction (preferred for the existing suite)

Use a hoisted setup plus a module mock of `../../config/db` so every controller/service importing the singleton receives the explicit client. The shape is:

```ts
const setup = vi.hoisted(() => {
  const path = require('node:path');
  const os = require('node:os');
  const databasePath = path.join(
    os.tmpdir(),
    `phase7a-http-e2e-${process.pid}-${Date.now()}.db`
  );
  process.env.DATABASE_URL = `file:${databasePath.replace(/\\/g, '/')}`;
  process.env.WHATSAPP_PROVIDER = 'none';
  return { databasePath };
});

vi.mock('../../config/db', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.DATABASE_URL! } },
  });
  return { prisma, __testPrisma: prisma };
});

import { __testPrisma as testPrisma } from '../../config/db';
```

Then:

- Replace the old `const prisma = ...`/imported singleton usage with `testPrisma` in `resetDatabase()`, `makeRecipient()`, `makeCampaignWithExecution()`, and all direct queries.
- In `beforeAll`, after `db push`, call:
  ```ts
  assertActualDatasource(testPrisma, setup.databasePath);
  ```
  where:
  ```ts
  function assertActualDatasource(client: PrismaClient, expectedPath: string) {
    const override = (client as any)._engineConfig?.overrideDatasources?.db?.url;
    if (!override) throw new Error('Cannot read actual Prisma datasource URL');
    const actual = new URL(override).pathname;
    if (path.resolve(actual) !== path.resolve(expectedPath)) {
      throw new Error(`Prisma client points at ${actual}, expected ${expectedPath}`);
    }
  }
  ```
  This uses the Prisma 5.22.0 private `_engineConfig.overrideDatasources.db.url` surface. Pin that version or add a sentinel fallback if it changes.
- Add a sentinel/protected-hash guard:
  - Compute SHA-256 of `prisma/data/japa.db` before the suite.
  - In `beforeEach`, after `resetDatabase()`, assert the protected hash is unchanged.
  - Optionally insert a unique sentinel row in the temp DB, query it through the explicit client and a separate read-only `node:sqlite` connection, and assert it exists only in temp and not in the protected DB.
- Add `await testPrisma.message.deleteMany({})` to `resetDatabase()` (and `media.deleteMany({})` if media are used), after deleting campaigns/executions so message FKs are not an issue.
- In `afterAll`, disconnect `testPrisma`, remove temp DB and all sidecars, and assert the protected hash is still unchanged.
- Remove the misleading comments at lines 28–29 and 254–255; remove the unused `PrismaClient` import if it is not used elsewhere.
- Add a per-test assertion that the temp `Message` count is the expected one (or zero before creation) and that the protected hash did not change. This turns the isolation property into a regression check.
- Do not rely on `vitest.setup.ts` deleting `DATABASE_URL`; either remove it or correct its comment. It is not a substitute for explicit injection.

### 5.3 Durable production-safe correction (recommended follow-up)

For long-term confidence, refactor route/controller construction to accept a `PrismaClient` (or a small `DbContext`) instead of importing the global singleton directly:

- Add `createPrismaClient(databaseUrl: string)` in `config/db.ts` or a factory module.
- Change controllers/services to accept `prisma` as a parameter/constructor argument, or provide route factories such as `createCampaignsRoutes(prisma)`.
- Keep a production default that uses the process-wide singleton only in `app.ts`/server bootstrap, not in controllers/services.
- In the HTTP test, build the Express app with the explicit temp client and pass it through the same factories.
- Add a startup/runtime assertion in tests and, if desired, a debug guard that logs/asserts the datasource path.
- Cover `campaignScheduler.service.ts:107`’s default `singletonPrisma`; if scheduler operations are exercised, pass the explicit client explicitly.

This is a broader source change and should be a separate approved change. It is preferable to a test-only mock if the goal is to prevent future global-singleton leakage in production code.

### 5.4 What not to do

- Do not “fix” this by deleting `DATABASE_URL` in `vitest.setup.ts`; that does not change the already-constructed singleton and can break other suites.
- Do not rely on the current temp-path guard; it checks the intended path, not the actual client.
- Do not run the repaired HTTP test until the explicit client/assertion/cleanup changes are in place and the protected DB hash is known.
- Do not execute tests against the protected DBs or uncertain targets.

## 6. Database fingerprint verification

### 6.1 Protected databases

| DB | Size | SHA-256 | Mtime | Migrations | Notes |
|---|---:|---|---|---|---|
| `prisma/data/japa.db` | 442,368 | `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` | 2026-12-23T17:39:12.327Z | none | Modified incident artifact; corrective end state; 1324 messages; 1 Campaign 14/new fixture; 2 executions/4 child/2 audits/28 logins/1 user/2 tags; non-unique `scheduleId`; duplicate n=2; ProviderState 0; integrity/FK clean |
| `prisma/data/japa-before-phase1-20261210-221225.db` | 364,544 | `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` | 2026-12-10T12:13:41.115Z | none | 9 recipients/1 user/301 audits/22 logins/2 tags/0 executions/messages; 12 ProviderState columns, no probe columns; not a full recovery point |

Both protected DBs were read-only inspected and hashed before/after; no writes/restores.

### 6.2 Temporary Gate 2 databases

| DB | Size | SHA-256 | Migrations | Key state |
|---|---:|---|---:|---|
| `gate2\empty.db` | 299,008 | `a3c404d2fcdf86de6155164d5474bbc665eef9d5dcadc93f83fbc86351313590` | 13 | 0 business rows except seeds; no UNIQUE; 14 ProviderState columns; status up to date; diff cosmetic only |
| `gate2\historical.db` | 299,008 | `9d4152d71e39010105cbcdf91d0eb2b4e954bf722f202b6231cad2fddc235536` | 13 | Campaign 1/Schedule 1/Execution 2 same `sched-test`/1 child/Message 1/Recipient 1/ProviderState 1; duplicate n=2; no UNIQUE; status up to date |
| `gate2\japa-copy.db` | 458,752 | `564574C3168490CC5C9144D8D5F775F567A0486890751CEA7AEA36643AB1A679` | 13 | 1317 messages/old Campaign 14 fixture/2 exec/4 child/2 audits/28 logins/1 user/2 tags; duplicate n=2; no UNIQUE; status up to date; data matches 17:39 backup and restore candidate |
| `gate2\japa-restore-candidate.db` | 438,272 | `8F15F8B27369F1C6FBACC9551AAD10610D8E99ADA58A602B81A5480B8D072510` | 0 | Logical pre-17:39 reconstruction from `japa-copy.db` after dropping migrations/VACUUM; old fixture; 1317 messages; not clean/proven |
| `gate2\before-copy.db` | 372,736 | `74bdeae8dc6e620b1f3bb6ff64eef52e3e459fae9d583ec73d341773ee37dd84` | 13 | 9 recipients/1 user/301 audits/22 logins/2 tags/0 executions/messages; 14 ProviderState columns; data matches protected before-phase1 DB |
| `gate2\rollback-pre.db` | 290,816 | `979e3621ad14007046664c2e60ba7491da0079ba49c346521d20cb1b41961b16` | 12 incl failed test | Old UNIQUE/1 execution/1 child/1 ProviderState row; no `new_CampaignExecution`; failed row unfinished |
| `gate2\rollback.db` | 299,008 | `c14cc9f23781b67e332b2b42269b56ae4feb287eb7a27ea51ad96f9be789bf99` | 14 incl failed test | #12/#13 applied; 2 exec/1 child; no UNIQUE/duplicate n=2; probe columns; leftover failed test row |
| `gate2\japa.db.after-tests.db` | 442,368 | `39AE18B6...` | 0 | Identical to current modified `japa.db`; evidence copy |

Additional sidecars `empty.db-journal`, `before-copy.db-journal`, `rollback.db-journal`, and `rollback-pre.db-journal` exist; all read-only integrity/FK checks were clean.

### 6.3 Comparison results

- `japa-copy.db` vs `japa-restore-candidate.db`: all 18 data tables OK, including Message 1317.
- `japa-copy.db` vs 17:39 backup: all 18 data tables OK.
- `before-copy.db` vs protected before-phase1 DB: all 18 data tables OK.
- `japa-copy.db` vs current modified `japa.db`: expected fixture replacement and Message 1317 vs 1324; all non-message table diffs 0.
- Current modified `japa.db` vs restore candidate: Message 1324 vs 1317 (`onlyLive` 7, `onlyCopy` 0); all non-message table diffs 0.
- Empty DB `migrate diff`: only cosmetic GlobalStop/ProviderState redefinition and named-index representation; no `CampaignExecution` diff.
- `japa-copy.db`/`before-copy.db` `migrate diff`: empty.

### 6.4 Integrity and journal notes

All temp DBs used `node:sqlite` with `readOnly: true` for inspections. `PRAGMA integrity_check` returned `ok` and `foreign_key_check` returned no rows for the inspected copies. The presence of journal sidecars means the files were not perfectly quiescent at inspection time, but no active write/lock was observed and the checks were clean. This is an evidence-cleanliness caveat, not a functional failure.

## 7. Outstanding risks

1. **Attribution of the 17:39 write remains unproven.** The HTTP7A mechanism is confirmed and the data shape is consistent, but the exact process/actor/PID is not. PID 9296 was inferred, not proven. The prior 16:54:13Z writer/PID 8160 is also unproven.
2. **No raw application test logs.** The 11/11, 23/23, 7/7, 12/12, and 12/12 results are reported, not log-verified or re-executed.
3. **HTTP7A harness defect is unresolved.** Until repaired, its 7/7 result cannot be used as clean-room evidence and it can write the protected DB.
4. **`japa-copy.db` provenance is ambiguous.** It is a baselined validation copy, not a pristine pre-test file. No clean pre-test snapshot exists.
5. **No clean pre-test snapshot.** The 17:39 backup contains the old Campaign 14 fixture; restoring it would reintroduce test fixture data and omit the seven new messages/new fixture. Byte-identical restore is impossible from available copies.
6. **Current `japa.db` lacks `_prisma_migrations`.** It is at the corrective end state but is not a cleanly baselined/migrated database. Live baselining remains a separate approved operation.
7. **#12 runner transaction/`foreign_keys` behavior is not statically proven.** Disposable copies succeeded, but the Prisma runner wrapping is unverified.
8. **Live #12/#13 no-op/baseline path is untested on `japa.db`.** The columns/non-unique state are present, but the journal/apply path must be verified without a destructive rebuild.
9. **Backup manifests are not verified live backups.** They lack DB paths and one size matches a different file; the 17:39 backup is the best pre-write snapshot but still contains the old fixture.
10. **Residual singleton risks.** `campaignScheduler.service.ts:107` has a default singleton; `vitest.setup.ts` is misleading; future code paths that omit explicit clients could leak to the protected DB.
11. **Test-5-6 was intentionally not run** because it loads `.env` and targets the configured/protected DB. It must be run later only against a disposable copy or with an explicit temporary URL.
12. **Old fixture external dependencies/references are not fully known.** The old message is unreferenced; other old fixture metadata was replaced/deleted. Restoring the old backup without reconciliation is not safe.

## 8. Gate 2 pass/fail

**Migration/DB safety: PASS.**

- 13/13 full-chain migration on an empty disposable DB.
- Historical UNIQUE removal with duplicate-insert success and child-row preservation.
- `japa-copy` rebuild preserves 18-table counts/checksums and the duplicate n=2.
- Before-phase1 #13 preserves all 17 non-ProviderState tables and adds the probe columns.
- Failure/rollback leaves the old schema/rows and no partial `new_CampaignExecution`.
- Integrity/FK clean; `migrate status` up to date; `migrate diff` empty or cosmetic-only.

**Application test evidence: NOT FULLY ESTABLISHED.**

- The four non-HTTP suites are statically consistent with explicit temp clients and claimed counts, but no raw logs were retained.
- The HTTP suite is not isolated and can write the protected DB; its 7/7 result is invalid as clean-room evidence.

**Overall Gate 2: CONDITIONAL PASS.**

If a binary verdict is required: **PASS for migration/DB safety; FAIL for HTTP7A test isolation/evidence certification.** The migration findings do not depend on the HTTP suite. The HTTP suite must be repaired and re-run before its result is used for acceptance.

## 9. Closure conditions

Gate 2 is not fully closed until:

1. The HTTP7A harness is repaired with an explicit temp `PrismaClient`, injection/mock of `config/db`, actual-datasource assertion, `Message` cleanup, protected-hash sentinel, and temp cleanup.
2. The repaired HTTP suite passes 7/7 with logs and proves the protected `japa.db` hash is unchanged.
3. The other four suites are re-run with logs (or their prior logs are produced) and their explicit-client/temp-DB properties are re-verified.
4. `vitest.setup.ts` is corrected/removed so it does not create a false sense of isolation.
5. A clean pre-test or authoritative recovery snapshot is identified; the 17:39 backup is treated as a pre-write snapshot with the old fixture, not a clean full recovery point.
6. Live baselining/repair, if still required, uses fresh verified backups, writer quiesce, a maintenance window, explicit approval, and post-verification; no `migrate deploy`/`resolve`/`db push` against protected DBs until then.
7. Gate 4 post-change review independently confirms schema/migration state, data checksums, app smoke tests, logs/errors, and Git tracking before Phase 10B.5.
8. The final report records the exact writer/actor investigation outcome or explicitly leaves it unresolved with the evidence that remains.

No Phase 10B.5 work is authorized by this review.

## Appendix A — Evidence and artifacts

- Protected DBs: `prisma/data/japa.db` (`39AE18B6...`) and `prisma/data/japa-before-phase1-20261210-221225.db` (`FF38FBE4...`), both read-only inspected.
- Temp Gate 2 DBs under `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\`: `empty.db`, `historical.db`, `japa-copy.db`, `japa-restore-candidate.db`, `before-copy.db`, `rollback-pre.db`, `rollback.db`, `japa.db.after-tests.db`, plus journal sidecars.
- Temp verification scripts: `compare-snapshot.cjs`, `verify-fixtures.cjs`, `check-rollback-objects.cjs`, `check-integrity.cjs`, `inspect-db.cjs`, `diff-tables.mjs`, `table-checksum.mjs`, `check-journal.mjs`, `provider-smoke.mjs`, `make-restore-candidate.mjs`.
- Backups: `storage/backups/backup-20261223T173910792Z-b7be4e.tar.gz` (best pre-write, old fixture; DB SHA `6879FDC183BF6E63F2F7823D7AE8FD686071A88DD2F3D3A7DC7C32D416908C25`), `backup-20261223T165412822Z-11c7d2.tar.gz`, `backup-20261223T165418396Z-0f40de.tar.gz`.
- Prior reports: `PHASE_10B_4R_1_MIGRATION_REPAIR_PLAN.md`, `PHASE_10B_4R_2_GATE2_DISPOSABLE_VALIDATION.md`, `PHASE_10B_4R_2A_DATABASE_INCIDENT_REVIEW.md`.
- Source references: `apps/server/src/config/db.ts:3`, `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts:26-45,92-98,148-162,179-236,254-255`, `apps/server/vitest.setup.ts:1-5`, `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql`, `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql`.

This report is an independent review artifact. It does not authorize a restore, live baselining, migration, test execution against protected targets, or Phase 10B.5.