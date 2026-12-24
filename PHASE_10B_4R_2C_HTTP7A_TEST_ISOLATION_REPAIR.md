# PHASE 10B.4R.2C — HTTP7A TEST ISOLATION REPAIR

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.2C — HTTP7A test isolation repair  
**Date:** 2026-12-24 (UTC)  
**Status:** Implementation and static validation complete. The repaired HTTP7A test was approved and executed; it passed 7/7 with both protected hashes unchanged and temporary cleanup verified. Raw output is retained. No Phase 10B.5 started.

## 1. Exact files modified

1. `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts` — 631 lines / 23,822 bytes. Rewritten to construct and use an explicit temp `PrismaClient`, mock the global config/db module, verify the actual datasource, guard protected DB hashes, clean messages/media, and clean temp sidecars.
2. `apps/server/vitest.setup.ts` — 7 lines / 430 bytes. Removed the misleading `beforeEach` deletion of `DATABASE_URL`; replaced it with a comment explaining that the file is not currently referenced and that explicit clients/mocks are required for isolation.

No production application source, Prisma schema, migration, `.env`/secret, dependency, or Git state was changed. Both files are currently untracked (`??`) in the working tree; no staging, commit, merge, or reset was performed.

## 2. Explanation of the original defect

`phase7a-e2e.http.test.ts` created a temp SQLite URL and assigned `process.env.DATABASE_URL` at runtime, but its static imports of the routes/controllers and `../../config/db` were hoisted above that assignment. `config/db.ts:3` constructs a module-level `new PrismaClient()` when the module is first evaluated, using the default `.env` URL (`file:./data/japa.db`).

Consequences:

- The global singleton was already bound to the protected `japa.db` before the temp URL was assigned.
- The test’s path guard checked the intended temp path, not the singleton’s actual datasource, so it passed while controller/service writes went to the protected DB.
- `resetDatabase()` used the global singleton and deleted protected rows. It did not delete `Message`, so B1–B7 accumulated seven messages and left old/new fixture message rows orphaned.
- The unused `PrismaClient` import and the comments claiming the singleton was forced before import were misleading.
- The prior 17:39 `japa.db` incident is consistent with this harness: the last B7 test leaves one Campaign 14 with two executions, two recipients, four child rows, and two audits; each B1–B7 test contributes one message, producing seven new messages. Exact writer/process attribution remains unproven.

## 3. Implementation details

### 3.1 Explicit temp client and module injection

- `vi.hoisted` creates a unique temp path under the OS temp directory, sets `process.env.DATABASE_URL` and `WHATSAPP_PROVIDER`, and runs before imports.
- A test-only `vi.mock('../../config/db', ...)` constructs an explicit `new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL! } } })` and exports it as `prisma`.
- The test imports that mocked export as `testPrisma`. Every route/controller/service operation in this test uses `testPrisma`.
- The mock replaces the config/db module for this test file only. It does not alter production behavior or other test files.

### 3.2 Injection coverage

Static inspection found:

- The only `new PrismaClient` in `apps/server/src` is `apps/server/src/config/db.ts:3`.
- The HTTP route graph’s controllers/services/utils import `prisma` from `../config/db` or `./config/db`.
- `campaignScheduler.service.ts` imports `prisma as singletonPrisma` from the same module, so it also receives the mocked explicit client.
- No app module constructs its own `PrismaClient` or falls back to another singleton.

Therefore, mocking `../../config/db` is the injection path for every route/controller/service exercised by this HTTP test. The test no longer relies on `process.env.DATABASE_URL` after static imports to retarget the global singleton.

### 3.3 Actual datasource verification

`assertActualDatasource()` runs before and after the schema-push setup. It executes:

```ts
const rows = await client.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
const main = rows.find((row) => row.name === 'main');
```

It resolves the `main` file path and compares it case-insensitively to the expected temp path. This uses SQLite’s own `PRAGMA database_list` metadata, not private Prisma internals. If the client points anywhere else, the test throws before any test data write.

### 3.4 Independent sentinel isolation check

`assertSentinelIsolation()`:

1. Creates a unique `Message` sentinel through `testPrisma`.
2. Opens the temp DB and protected `japa.db` with `node:sqlite` `DatabaseSync` in read-only mode.
3. Counts the sentinel by name in each database.
4. Requires exactly 1 in the temp DB and 0 in protected `japa.db`.
5. Deletes the sentinel through `testPrisma` in a `finally` block.

This is independent of the Prisma client configuration and directly proves that writes via the explicit client land in the temp DB, not protected `japa.db`.

### 3.5 Protected database SHA-256 guards

The test defines both protected databases with their expected incident-state hashes:

- `prisma/data/japa.db` — `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`
- `prisma/data/japa-before-phase1-20261210-221225.db` — `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A`

`verifyProtectedDatabases()` runs first in `beforeAll` and fails if either hash differs. `assertProtectedDatabasesUnchanged()` runs:

- before and after `resetDatabase()` in `beforeEach`,
- after every test in `afterEach`,
- after temp cleanup in `afterAll`.

Hash computation uses `node:crypto` and `node:fs` directly, not Prisma. Final verification confirmed both protected hashes remained unchanged after the implementation/static checks.

### 3.6 Message and fixture cleanup

`resetDatabase()` now uses `testPrisma` and deletes in foreign-key-safe order:

1. Independent/queue tables: `recipientSendClaim`, `inFlightRequest`, `recipientSuppression`, `globalStop`.
2. Join/audience rows: `campaignRecipient`, `campaignSchedule`, `recipientTag`.
3. Execution children: `campaignExecutionRecipient`, then `campaignExecution`.
4. Parents: `campaign`, then `recipient`.
5. Independent state/audit: `providerState`, `auditLog`.
6. New: `media`, then `message`.

This preserves the existing RESTRICT/CASCADE behavior: execution children before campaigns, join rows before campaigns/recipients, and media before messages. It removes all test-created messages and media, including the seven accumulated HTTP7A messages from the old defect.

### 3.7 Temporary cleanup and setup correction

`afterAll` now:

- closes the HTTP server and waits for closure (`closeAllConnections` plus callback),
- disconnects the explicit `testPrisma`,
- releases restore-guard state,
- removes the temp DB plus `-wal`, `-shm`, and `-journal` sidecars,
- re-checks both protected hashes after cleanup.

`apps/server/vitest.setup.ts` no longer deletes `DATABASE_URL` in `beforeEach`. It is not referenced by either Vitest config, and deleting the env var later cannot retarget the import-time global singleton. The file now documents that explicit clients or module mocks are required.

## 4. Database-client injection path

```text
vi.hoisted:
  temp DB path + DATABASE_URL + WHATSAPP_PROVIDER
        |
        v
vi.mock('../../config/db'):
  new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } })
        |
        +--> testPrisma (test direct queries/reset/sentinel)
        |
        +--> campaignsRoutes / dashboardRoutes
                |
                +--> controllers
                        |
                        +--> services/utils importing ../config/db
                                |
                                +--> same mocked explicit prisma
```

No route or service silently falls back to the global singleton in this test because the config/db module itself is mocked. The only app-side construction site is config/db.ts:3, which is replaced.

## 5. Actual datasource verification mechanism

Two layers are used:

1. **Datasource path assertion:** `PRAGMA database_list` through the explicit client, comparing the `main` file path to the unique temp path. Called before schema setup and again after it.
2. **Sentinel isolation assertion:** a unique Message row written through the explicit client is checked via separate read-only `node:sqlite` connections to the temp and protected databases. Temp count must be 1; protected count must be 0.

No private Prisma internals are used. The sentinel check is independent of the client’s configuration and would fail if the client wrote to the protected DB.

## 6. Protected database hash checks

The guard records the expected SHA-256 of both protected DBs before setup, verifies them, and re-checks after setup, before/after each test, after each test, and after cleanup. It reads file bytes directly with `node:crypto`/`node:fs`; it does not use Prisma or write either database.

Final static-check hashes:

- `japa.db`: `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`
- `japa-before-phase1-20261210-221225.db`: `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A`

## 7. Static validation results

- `npx tsc --noEmit -p apps/server/tsconfig.json` — passed with no output.
- `git diff --check` on both changed files — passed with no whitespace errors.
- Static scan confirmed only `apps/server/src/config/db.ts:3` constructs a `PrismaClient`.
- Static scan confirmed exactly one `vi.mock('../../config/db', ...)` in the HTTP test.
- Static scan confirmed all test database operations use `testPrisma`; no leftover singleton `prisma.*` operations.
- Unused imports removed: value `PrismaClient`, `requestGlobalStop`, `clearGlobalStop`, `beginRestore`, `isRestoreActive`.
- Misleading comments at the old import/setup points were replaced with accurate explanations.
- Protected DB hashes re-verified unchanged after the edits.

The first execution attempt stopped during `beforeAll` before any database write because the hash guard compared the lowercase hex digest from `crypto` with the uppercase expected literal. The actual protected hash content was identical; the comparison was normalized to lowercase and the test was re-run. The approved HTTP7A suite then passed 7/7.

Not performed beyond the approved HTTP7A run:

- No full test suite.
- No application smoke tests.
- No writes/restores/replaces to either protected DB.
- No Prisma migrations, `migrate resolve`, or seed execution.
- No schema/migration/.env/production behavior changes.

## 8. Runtime verification and remaining steps

### 8.1 Post-approval execution

The approved command was run only for the HTTP7A suite:

`npx vitest run apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts`

Raw logs retained:

- First attempt: `C:\Users\DELL\AppData\Local\Temp\kilo\http7a-run-20261224.log` — exit 1, 7 skipped. It stopped in `beforeAll` before any write because the SHA-256 guard compared the lowercase hex digest with the uppercase expected literal. The protected hash content was identical; this was a test-harness comparison bug, not a protected-DB change. The comparison was normalized to lowercase and the test was re-run.
- Second attempt: `C:\Users\DELL\AppData\Local\Temp\kilo\http7a-run-20261224b.log` — exit 0, 1 test file passed, 7/7 tests passed, duration 3.48s. Output showed the temp SQLite database and Prisma schema sync.

Independent post-run verification:

- `japa.db` SHA-256: `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` — unchanged.
- `japa-before-phase1-20261210-221225.db` SHA-256: `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` — unchanged.
- Temp DB `phase7a-http-e2e-3160-1798094247037.db` and its `-wal`, `-shm`, and `-journal` sidecars: all absent.
- No `phase7a-http-e2e-*` entries remained in `$env:TEMP`.
- No datasource assertion, sentinel, leak, fallback, or cleanup failure was reported.

### 8.2 Remaining runtime verification steps

- None required for the approved HTTP7A run. Retain both logs for audit.
- Do not run the full suite or application smoke tests under this approval.
- Any re-run must use the same command and retain raw output; stop immediately on hash, datasource, sentinel, leak/fallback, or cleanup failure.
- Re-run `npx tsc --noEmit -p apps/server/tsconfig.json` after any further edits.
- Phase 10B.5 remains unauthorized.

## 9. Git diff summary

- `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts` — untracked new/modified test file, 631 lines / 23,822 bytes.
- `apps/server/vitest.setup.ts` — untracked new/modified test setup file, 7 lines / 430 bytes.
- Because both are untracked, `git diff` produces no tracked diff; `git status --short` shows `??` for both.
- No tracked production/source/schema/migration files were modified.
- No staging, commit, merge, reset, or branch operation was performed.

## 10. Stop condition

Implementation, static validation, and the approved post-approval HTTP7A run are complete: 7/7 passed, both protected hashes are unchanged, and temporary-file cleanup is verified. Runtime isolation is demonstrated for this suite only. No full suite or smoke tests were run, and no migrations were executed. Wait for explicit approval before beginning Phase 10B.5.