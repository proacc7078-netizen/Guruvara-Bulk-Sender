# PHASE 10B.4R.2A — DATABASE INCIDENT REVIEW

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.2A — Database incident review  
**Parent:** `PHASE_10B_4R_2_GATE2_DISPOSABLE_VALIDATION.md`  
**Date:** 2026-12-23 (UTC)  
**Status:** Read-only incident review completed. No restore, replace, migration, seed, or repair was performed. The modified `prisma/data/japa.db` is retained as evidence. This report stops and awaits explicit approval; Phase 10B.5 was not started.

---

## 1. Executive summary

- At approximately `2026-12-23T17:39:12Z`, protected DB `prisma/data/japa.db` was modified. Its size remained `442,368` bytes, but its SHA-256 changed from `27AB064ACF0718A32E52B86E7B4E5D251C2C75A8843835872F8AE271B55DD4C3` to `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`. Its mtime is `2026-12-23T17:39:12.327Z`.
- The write replaced the old HTTP7A fixture with a new HTTP7A fixture and added seven messages:
  - Old fixture absent from current: Campaign `cmy0dhbyv001sm29epu12f9ch`, Schedule `cmy0dhbz1001um29eljejn1w7`, executions `cmy0dhbz8001wm29elhaliz4d` and `cmy0dhc0p0022m29el1p8j9u8`, recipients `cmy0dhbze001xm29eb6tera41` and `cmy0dhbzr001ym29ei7dmi2no`, four child rows, and audits `cmy0dhc0d001zm29es5o63nam` / `cmy0dhc0y0023m29e0l4puy9k`.
  - New fixture present in current: Campaign `cmy0f36j6001rw2o3700sfbzm`, Schedule `cmy0f36jf001tw2o3e0oeyymw`, executions `cmy0f36jn001vw2o3wbzobi47` and `cmy0f36lu0021w2o3s4ml4ijo`, recipients `cmy0f36jw001ww2o38wrmrbwl` and `cmy0f36kd001xw2o34k2taom5`, four child rows, and audits `cmy0f36lc001yw2o3t54e957k` / `cmy0f36ma0022w2o3r0abdd2q`.
  - `Message` count went from 1317 to 1324. The seven new rows are HTTP7A Messages 1, 2, 3, 5, 8, 9, and 14. The old seven HTTP7A fixture messages remain. Non-message table counts match the 17:39 backup: Campaign 1, Schedule 1, Execution 2, child rows 4, Recipient 2, User 1, AuditLog 2, LoginAttempt 28, Tag 2, ProviderState 0, GlobalStop 0.
- High-confidence root cause: `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts` uses the global `prisma` singleton from `apps/server/src/config/db.ts:3`, which is constructed at import time with the root `.env` value `DATABASE_URL="file:./data/japa.db"` (`.env:2`). The test assigns a temporary `DATABASE_URL` at line 45, but its static imports at lines 92–98 are hoisted and evaluated before the module body. The singleton is therefore already bound to `japa.db`; assigning `DATABASE_URL` later does not retarget it. `beforeAll` writes through the imported singleton, `resetDatabase` deletes campaign/execution/recipient/audit/provider-state rows but not `Message`, and B1–B7 each create one message, so seven new messages accumulate. The temp-path guard checks the intended temp path, not the singleton's actual database path. The exact writing process/actor is not proven; the phase7a HTTP E2E run is the only harness whose fixture/content/timing match and is the most likely writer.
- No evidence of legitimate production data loss was found. All affected rows are HTTP7A/control test fixtures. However, there is no legitimate production baseline in the available backups, and the old fixture's external dependencies/references are unknown. The old fixture's seven messages are all unreferenced; the new fixture's message 14 is referenced by the new Campaign and both new executions; the other six new messages are orphaned.
- Current schema already has the corrective end state: `CampaignExecution.scheduleId` is nullable/non-unique, and `ProviderState` has `breakerProbeOwner`, `breakerProbeEpoch`, and `providerAuthFailed`. However, current `japa.db` has no `_prisma_migrations` table. Corrective migrations #12 and #13 are new/uncommitted and were validated only on disposable copies. `japa-before-phase1-...db` lacks the two probe columns and is not a restore point.
- Restore assessment: the 17:39 backup is the best pre-write snapshot but contains the old fixture and 1317 messages. The restore candidate is a logical pre-write reconstruction derived from `japa-copy.db` with `_prisma_migrations` dropped and VACUUM; it also contains the old fixture/1317 messages and is not byte-identical. Restoring either would revert the 17:39 write but reintroduce the old test fixture and remove the seven new messages/new fixture. It is not a clean pre-test state. The 16:54:12 backup is a partial Campaign 5 state; the 16:54:18 backup is a separate Control Campaign 6 test DB. No clean pre-test snapshot containing all legitimate base data is available.
- Recommendation: preserve the current modified DB as evidence, take a fresh verified backup before any restore/repair, decide the data policy explicitly, fix the HTTP test harness before any further test runs, and baseline/migrate only after approval. Do not restore/replace `japa.db` now.

---

## 2. Timeline

All times UTC unless noted. Local time is UTC+05:30.

| Time | Event / evidence |
|---|---|
| `2026-12-23T16:53:34.624Z` | Earlier backup `042240` (434,176 bytes, SHA `5d096cea...`) recorded in prior context; not a 17:39 restore point. |
| `2026-12-23T16:54:12.822Z` | Backup `11c7d2` created: 438,272 bytes, SHA `27250A3D...`; partial Campaign 5 state, 1314 messages, 1 completed execution, 3 recipients, 3 child rows, 0 audits. |
| `2026-12-23T16:54:13.207Z–283Z` | Old HTTP7A fixture rows/audit created (Campaign 14, schedule, paused/pending executions, recipients, four child rows, two audits). This write is separate from the 17:39 write and its process/actor is unproven. |
| `2026-12-23T16:54:18.396Z` | Backup `0f40de` created: 278,528 bytes, SHA `0DF8919A...`; separate Control Campaign 6 test DB, 6 messages, 4 recipients, 1 execution, 4 child rows, 0 users/tags/logins/audits. |
| `~2026-12-23T17:34:42.135Z` | `japa-copy.db` created, 458,752 bytes, SHA `564574C3...`; old fixture/1317 messages; later baselined and #12 applied for Gate 2 validation. |
| `2026-12-23T17:39:10.792Z` | Backup `b7be4e` created: 438,272 bytes, SHA `6879FDC1...`; old fixture/1317 messages, 2 executions/4 child rows/2 recipients/1 campaign/1 schedule/2 audits/28 logins/1 user/2 tags; no `_prisma_migrations`; non-unique `scheduleId`; duplicate old schedule n=2; integrity/FK clean. This is the best pre-17:39 snapshot. |
| `2026-12-23T17:39:12.204Z–323Z` | New HTTP7A fixture rows/audit created; seven new messages created from `1798047551057` (`17:39:11.057Z`) through `1798047552204` (`17:39:12.204Z`). `japa.db` mtime `17:39:12.327Z`, SHA `39AE18B6...`; size still 442,368. |
| `2026-12-23T17:40:12.289Z` (next eligible) | `storage/backups/.activity-backup-pending.json` records a pending backup, trigger `campaign-execution-rerun-failed`, `nextEligibleAt 1798047612289` (`17:40:12.289Z`). No post-17:39 backup was observed. |
| `2026-12-23T17:43:09.942Z` | `japa-restore-candidate.db` created from `japa-copy.db` with `_prisma_migrations` dropped and VACUUM: 438,272 bytes, SHA `8F15F8B2...`; old fixture/1317 messages; no migrations. |
| `2026-12-23T17:44Z` | Gate 2 disposable-validation report completed; incident recorded there but no restore performed. |

The exact process/actor for the 17:39 write and the separate 16:54:13 write is not proven. The 16:54:13 write is an older, separate fixture write; do not conflate it with the 17:39 HTTP-test incident.

---

## 3. Evidence inventory and data-level findings

### 3.1 Artifact inventory

| Artifact | Size | SHA-256 | mtime / provenance | Key data/schema notes |
|---|---:|---|---|---|
| `prisma/data/japa.db` (current modified) | 442,368 | `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` | `2026-12-23T17:39:12.327Z`; live current | New fixture/1324 messages; old fixture absent except old messages; no `_prisma_migrations`; non-unique `scheduleId`; duplicate new schedule n=2; 14 ProviderState columns incl probe; integrity/FK clean. |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa.db.after-tests.db` | 442,368 | `39AE18B6...` (same as current) | Copy of current after smoke tests | Identical hash/size; evidence copy. |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-copy.db` | 458,752 | `564574C3168490CC5C9144D8D5F775F567A0486890751CEA7AEA36643AB1A679` | `2026-12-23T17:34:42.135Z`; pre-test copy, later baselined/#12 | Old fixture/1317 messages; 13 migrations incl #12/#13; non-unique; duplicate old schedule n=2; integrity/FK clean. |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-restore-candidate.db` | 438,272 | `8F15F8B27369F1C6FBACC9551AAD10610D8E99ADA58A602B81A5480B8D072510` | `2026-12-23T17:43:09.942Z`; derived from `japa-copy.db` with migrations dropped and VACUUM | Old fixture/1317 messages; no migrations; non-unique; duplicate old schedule n=2; integrity/FK clean; not byte-identical. |
| `storage/backups/backup-20261223T173910792Z-b7be4e.tar.gz` DB | 438,272 | `6879FDC183BF6E63F2F7823D7AE8FD686071A88DD2F3D3A7DC7C32D416908C25` | `2026-12-23T17:39:10.792Z`; activity backup | Old fixture/1317 messages; no migrations; non-unique; duplicate old schedule n=2; integrity/FK clean. Archive SHA `DCF74A53...`. |
| `storage/backups/backup-20261223T165412822Z-11c7d2.tar.gz` DB | 438,272 | `27250A3DA6124E43F7FD46614FFE16BFDF1577A16BA7A0D6D56603BB6FE59E31` | `2026-12-23T16:54:12.822Z`; activity backup | Partial Campaign 5/1314 messages; no migrations; non-unique; integrity/FK clean. Archive SHA `990395C5...`. |
| `storage/backups/backup-20261223T165418396Z-0f40de.tar.gz` DB | 278,528 | `0DF8919AF2B1E0F96F2C219751E7F612CE5174365278B4A3F6DFF185BDD4C1CB` | `2026-12-23T16:54:18.396Z`; activity backup | Control Campaign 6/6 messages; no migrations; non-unique; integrity/FK clean. Archive SHA `C7B93DB0...`. |
| `prisma/data/japa-before-phase1-20261210-221225.db` | 364,544 | `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` | `2026-12-10T12:13:41.115Z`; older protected snapshot | 0 campaigns/messages/executions; 9 recipients, 1 user, 301 audits, 22 logins, 2 tags; 12 ProviderState columns incl `providerAuthFailed` but no probe columns; no migrations; non-unique; integrity/FK clean. Not a restore point. |

### 3.2 Key row counts

All other tables are zero for the recent/current/backup databases unless noted. `CampaignExecutionRecipient` is abbreviated as “Child”.

| Artifact | Message | Campaign | Schedule | Exec | Child | Recipient | User | Audit | Login | Tag | ProviderState | GlobalStop | Migrations table | Integrity/FK |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Current `japa.db` | 1324 | 1 | 1 | 2 | 4 | 2 | 1 | 2 | 28 | 2 | 0 | 0 | 0 | ok / 0 |
| `japa.db.after-tests.db` | 1324 | 1 | 1 | 2 | 4 | 2 | 1 | 2 | 28 | 2 | 0 | 0 | 0 | ok / 0 |
| `japa-copy.db` | 1317 | 1 | 1 | 2 | 4 | 2 | 1 | 2 | 28 | 2 | 0 | 0 | 13 (incl #12/#13) | ok / 0 |
| `japa-restore-candidate.db` | 1317 | 1 | 1 | 2 | 4 | 2 | 1 | 2 | 28 | 2 | 0 | 0 | 0 | ok / 0 |
| 17:39 backup DB | 1317 | 1 | 1 | 2 | 4 | 2 | 1 | 2 | 28 | 2 | 0 | 0 | 0 | ok / 0 |
| 16:54:12 backup DB | 1314 | 1 | 1 | 1 | 3 | 3 | 1 | 0 | 28 | 2 | 0 | 0 | 0 | ok / 0 |
| 16:54:18 backup DB | 6 | 1 | 1 | 1 | 4 | 4 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | ok / 0 |
| before-phase1 DB | 0 | 0 | 0 | 0 | 0 | 9 | 1 | 301 | 22 | 2 | 0 | 0 | 0 | ok / 0 |

- Current vs restore candidate: `Message` 1324 vs 1317 (`onlyLive` 7, `onlyCopy` 0); all non-message table counts match.
- Current vs 17:39 backup: `Message` 1324 vs 1317; all non-message table counts match. The non-message fixture IDs are replaced (old → new), while old messages remain.
- `japa-copy` and restore candidate carry the old fixture and 1317 messages. The 17:39 backup also carries the old fixture and 1317 messages.
- 16:54:12 is a partial Campaign 5 state: 1 completed execution, 3 recipients, 3 child rows (FAILED/FAILED/SENT), 0 audits, 1314 messages.
- 16:54:18 is a separate Control Campaign 6 test DB: 1 execution, 4 recipients, 4 child rows (FAILED/SENT/FAILED/PENDING), 6 messages, 0 users/tags/logins/audits.
- before-phase1 is an older snapshot: 9 recipients, 1 user, 301 audits, 22 logins, 2 tags, and zero campaigns/messages/executions/child rows/ProviderState/GlobalStop.

### 3.3 Fixture row inventory

| Row group | Old HTTP7A fixture (PID 8160) | New HTTP7A fixture (PID 9296) | Current / restore-candidate status |
|---|---|---|---|
| Campaign | `cmy0dhbyv001sm29epu12f9ch` — HTTP7A Campaign 14 | `cmy0f36j6001rw2o3700sfbzm` — HTTP7A Campaign 14 | Current/new only; candidate/17:39 backup/old only. |
| Schedule | `cmy0dhbz1001um29eljejn1w7` | `cmy0f36jf001tw2o3e0oeyymw` | Current/new only; candidate/backup/old only. |
| Execution 1 | `cmy0dhbz8001wm29elhaliz4d` — PAUSED | `cmy0f36jn001vw2o3wbzobi47` — PAUSED | Current/new only; candidate/backup/old only. |
| Execution 2 | `cmy0dhc0p0022m29el1p8j9u8` — PENDING | `cmy0f36lu0021w2o3s4ml4ijo` — PENDING | Current/new only; candidate/backup/old only. |
| Recipient 1 | `cmy0dhbze001xm29eb6tera41` — http7a-8160-14 | `cmy0f36jw001ww2o38wrmrbwl` — http7a-9296-14 | Current/new only; candidate/backup/old only. |
| Recipient 2 | `cmy0dhbzr001ym29ei7dmi2no` — http7a-8160-15 | `cmy0f36kd001xw2o34k2taom5` — http7a-9296-15 | Current/new only; candidate/backup/old only. |
| Child rows | 4 rows: FAILED/FAILED/PENDING/PENDING | 4 rows: FAILED/FAILED/PENDING/PENDING | Current/new only; candidate/backup/old only. |
| AuditLog 1 | `cmy0dhc0d001zm29es5o63nam` — EXECUTION_PAUSE | `cmy0f36lc001yw2o3t54e957k` — EXECUTION_PAUSE | Current/new only; candidate/backup/old only. |
| AuditLog 2 | `cmy0dhc0y0023m29e0l4puy9k` — EXECUTION_RERUN_FAILED | `cmy0f36ma0022w2o3r0abdd2q` — EXECUTION_RERUN_FAILED | Current/new only; candidate/backup/old only. |
| Messages | 7 HTTP7A messages: 1, 2, 3, 5, 8, 9, 14; old message 14 `cmy0dhbyp001qm29ebn8pnbcx` remains | 7 HTTP7A messages: 1, 2, 3, 5, 8, 9, 14; new message 14 `cmy0f36iz001pw2o3dj26ijwj` | Current has old 7 + new 7 = 14 fixture messages plus 1310 base messages. Candidate/17:39 backup has old 7 only. |

Key fixture timestamps:

- Old fixture Campaign 14 created `1798044853207` (`16:54:13.207Z`); old rows updated `1798044853207–1798044853483` (`16:54:13.207–13.483Z`).
- Old seven messages created `1798044852443–1798044853201` (`16:54:12.443–13.201Z`).
- New fixture Campaign 14 created `1798047552210` (`17:39:12.210Z`); new rows updated `1798047552210–1798047552397` (`17:39:12.210–12.397Z`).
- New seven messages created `1798047551057–1798047552204` (`17:39:11.057–12.204Z`).

### 3.4 Message-reference analysis

- Old fixture messages: all seven old HTTP7A fixture message IDs have 0 `Campaign`, 0 `CampaignExecution`, and 0 `Media` references. Old message 14 `cmy0dhbyp001qm29ebn8pnbcx` remains in current but is unreferenced.
- New fixture message 14 `cmy0f36iz001pw2o3dj26ijwj` is referenced by 1 Campaign and 2 CampaignExecution rows (the new fixture).
- New messages 1, 2, 3, 5, 8, and 9 have 0 references. They were created by B1–B6 and their campaigns/executions were deleted by later resets, leaving orphaned message rows.
- Current `Message` count 1324 = 1317 base/pre-test messages + 7 new test messages. The old seven fixture messages remain because `resetDatabase()` does not delete `Message`.
- `japa-copy`/candidate/17:39 backup have 1317 messages and the old fixture. The 17:39 backup's seven old messages are unreferenced; the new seven are absent.
- 16:54:12 has 1314 messages and no Campaign 14 old/new fixture; 16:54:18 has 6 messages from Control Campaign 6.
- Current HTTP7A name-like message counts are 314, versus 307 in the 17:39 backup and 304 in the 16:54:12 backup. This includes accumulated historical test messages, not just the 7 new ones.

### 3.5 Schema / migration / integrity state

| Artifact | ProviderState columns | `_prisma_migrations` | `CampaignExecution.scheduleId` | Integrity/FK |
|---|---|---|---|---|
| Current `japa.db`, 17:39 backup, 16:54:12 backup, 16:54:18 backup, restore candidate | 14 incl `breakerProbeOwner`, `breakerProbeEpoch`, `providerAuthFailed` | 0 | Nullable/non-unique; current/17:39/candidate duplicate schedule n=2; 16:54 states no duplicate | `ok` / 0 |
| `japa-copy.db` | 14 incl probe | 13 rows incl #12/#13 | Nullable/non-unique; duplicate old schedule n=2 | `ok` / 0 |
| before-phase1 DB | 12 incl `providerAuthFailed`, but lacks probe columns | 0 | Nullable/non-unique | `ok` / 0 |

- Current `japa.db` schema is already at the corrected end state: non-unique `scheduleId`, four named indexes plus PK autoindex, and ProviderState probe columns. It has no `_prisma_migrations`, so migration provenance/history is missing.
- Corrective migrations:
  - `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql` rebuilds `CampaignExecution` without UNIQUE, preserving rows and child rows, then recreates the four indexes. It requires `PRAGMA foreign_keys = OFF` outside a transaction.
  - `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql` adds `breakerProbeOwner TEXT` and `breakerProbeEpoch INTEGER NOT NULL DEFAULT 0`.
  - Both are new/uncommitted. They were validated on disposable copies, not applied to protected DBs in this review.
- Historical migrations:
  - `20260919000000_execution_foundation/migration.sql:5` has `scheduleId TEXT UNIQUE`.
  - `20261126000000_provider_state/migration.sql:5–17` creates `ProviderState` without the probe columns.
- `prisma/schema.prisma` has non-unique `scheduleId` at lines 182–185, probe columns at 291–292, and stale comments at 149–151/165–168 still describing a unique `scheduleId`.
- `japa-before-phase1-...db` is schema-incompatible with current `ProviderState` in exactly the two probe columns; #13 would be required there. Its zero executions mean #12 is unnecessary.
- `japa-copy.db` has 13 migrations including #12/#13, carries the old fixture, and is a Gate 2 validation copy, not a restore candidate.
- Restore candidate has no migrations table and is a logical pre-write reconstruction, not a byte-identical original.

---

## 4. Root cause analysis

### 4.1 The harness bug

1. `apps/server/src/config/db.ts:3` executes `export const prisma = new PrismaClient();` at module import time.
2. Root `.env:2` sets `DATABASE_URL="file:./data/japa.db"`. There is no `apps/server/.env`, so the server/prisma default resolves to `prisma/data/japa.db` (Prisma resolves relative to the schema directory).
3. `phase7a-e2e.http.test.ts:28–43` computes a temp path and a temp `DATABASE_URL`, and lines 41–43 throw only if the intended path is outside `tmpdir()` or under the protected prefix.
4. Lines 45–46 set `process.env.DATABASE_URL = databaseUrl` and `WHATSAPP_PROVIDER='none'` in the module body. However, static imports at lines 92–98 (`campaignsRoutes`, `dashboardRoutes`, `prisma`, adapters, etc.) are hoisted and evaluated before the module body. When `../../config/db` is loaded, its module-level `new PrismaClient()` runs with the old/default root `.env` URL, i.e. `japa.db`. The later `process.env.DATABASE_URL` assignment affects only future client construction, not the existing singleton.
5. Lines 238–252 run `prisma db push` with the temp URL via `execFileSync` env, which is correct for `db push`, but the imported `prisma` singleton is still bound to `japa.db`. Lines 254–255 explicitly say to use the imported singleton, reinforcing the bug.
6. Lines 275–279 call `resetDatabase()` before each test. `resetDatabase` lines 148–162 deletes `recipientSendClaim`, `inFlightRequest`, `recipientSuppression`, `globalStop`, `campaignRecipient`, `campaignSchedule`, `recipientTag`, `campaignExecutionRecipient`, `campaignExecution`, `campaign`, `recipient`, `providerState`, and `auditLog`, but not `Message`.
7. `makeCampaignWithExecution` line 185 creates one `Message` per invocation before the campaign/execution/recipients. B1–B7 each call it once, so seven new message rows are created across the run. Later resets delete the campaigns/executions/recipients/audits but leave the messages.
8. B7 leaves a fixture with 2 executions, 2 recipients, 4 child rows, and 2 audit logs. That matches the new fixture in `japa.db`. The other six new messages were created by B1–B6 and are orphaned because their campaigns/executions were deleted.
9. `afterAll` lines 281–298 deletes the temp DB/sidecars, not `japa.db`; it cannot undo the writes already made through the singleton.
10. The guard at lines 36–43 checks `resolvedDbPath` (the intended temp path) and the guard at lines 239–241 checks `databasePath` (the intended temp path). Neither checks the actual datasource URL of the singleton. The test therefore believes it is isolated while it writes to the protected DB.

### 4.2 Why the old fixture was replaced and messages remained

- Each reset deletes the old Campaign 14 campaign, schedule, executions, recipients, child rows, audits, and provider state. It does not delete messages.
- The new B7 fixture is inserted into the now-empty non-message tables. The old seven HTTP7A message rows remain, so current `Message` count is 1324 rather than 1317.
- The old fixture's messages are all unreferenced; the new fixture's message 14 is referenced; the other six new messages are orphaned. This is consistent with repeated resets across B1–B7, where each earlier campaign/execution/recipient/audit is deleted but its message remains.

### 4.3 Writer/process confidence

- High confidence: the data-level effect (old fixture replaced, seven new messages, orphaned old messages, new fixture referenced) and the harness mechanism.
- The phase7a HTTP E2E test is the only harness whose fixture names, B1–B7 sequence, and timing align with the 17:39 write. Its temp DB and guard output appeared to pass, but the singleton was actually writing to `japa.db`.
- Exact process/actor is not proven. No process list, listener, or application log conclusively identifies the PID/user/command at 17:39:12Z. Do not name a specific PID or actor beyond inference.
- The 16:54:13Z old-fixture write is a separate, unverified write. It may have been another test/harness run; it is not evidence for the 17:39 incident.
- The app smoke tests before the incident passed: rerun `11/11`, phase7a service `23/23`, phase7a HTTP `7/7`, circuit breaker `12/12`, provider-auth recovery `12/12`. `prisma validate` exits 0. The HTTP E2E suite itself passed 7/7 because its assertions never checked the actual singleton datasource path.

### 4.4 Why the test suite is not safe

- The HTTP test needs either:
  - an explicit `new PrismaClient({ datasources: { db: { url: databaseUrl } } })` and injection/use of that client for all writes/assertions (the pattern in `phase7a-e2e.service.test.ts:265` and dynamic import at `:295`), or
  - a setup that applies `DATABASE_URL` before static imports and then resets module state/`vi.resetModules()` with dynamic imports, plus a guard on the actual singleton datasource URL.
- `vitest.setup.ts:3–5` deletes `DATABASE_URL` in a `beforeEach` (its comment says “before each test file”), but it cannot hoist the test file's static imports or retroactively rebind an already-created singleton.
- `resetDatabase()` must either delete `Message` or isolate messages per test (for example, a fresh temp DB per test/file). Clearing only non-message tables is not sufficient.
- The temp path guard should compare the actual Prisma datasource URL/path, not just the intended temp path.

---

## 5. Backup and restore-candidate assessment

| Source | Data state | Migrations/schema | Integrity/FK | Restore suitability |
|---|---|---|---|---|
| 17:39 backup `b7be4e` | Old fixture/1317 messages; 2 executions/4 child rows/2 recipients/1 campaign/1 schedule/2 audits/28 logins/1 user/2 tags | No `_prisma_migrations`; non-unique schedule; duplicate old schedule n=2; 14 ProviderState columns | ok / 0 | Best pre-17:39 snapshot. Restoring would revert the 17:39 write but reintroduce the old fixture and remove the 7 new messages/new fixture. Not a clean pre-test state. |
| Restore candidate `japa-restore-candidate.db` | Old fixture/1317 messages; 2 executions/4 child rows/2 recipients/1 campaign/1 schedule/2 audits/28 logins/1 user/2 tags | No migrations; non-unique; duplicate old schedule n=2; 14 ProviderState columns | ok / 0 | Logical pre-write reconstruction from `japa-copy.db`; not byte-identical; CampaignExecution rebuilt/VACUUM. Same old-fixture/7-new-message gap as the 17:39 backup. |
| `japa-copy.db` | Old fixture/1317 messages; 2 executions/4 child rows/2 recipients/1 campaign/1 schedule/2 audits/28 logins/1 user/2 tags | 13 migrations incl #12/#13; non-unique; duplicate old schedule n=2 | ok / 0 | Gate 2 validation copy, not a restore candidate; includes migration journal and is 458,752 bytes. |
| 16:54:12 backup `11c7d2` | Partial Campaign 5/1314 messages; 1 completed execution; 3 recipients; 3 child rows FAILED/FAILED/SENT; 0 audits; 1 user/2 tags/28 logins | No migrations; non-unique | ok / 0 | Partial pre-test state, not a before/after for 17:39; lacks Campaign 14/old fixture. |
| 16:54:18 backup `0f40de` | Separate Control Campaign 6/6 messages; 4 recipients; 1 execution; 4 child rows FAILED/SENT/FAILED/PENDING; 0 users/tags/logins/audits | No migrations; non-unique | ok / 0 | Separate test DB; not `japa.db`; not a restore point. |
| before-phase1 DB | 0 campaigns/messages/executions; 9 recipients; 1 user; 301 audits; 22 logins; 2 tags; 0 ProviderState/GlobalStop | No migrations; non-unique; 12 ProviderState columns without probe columns | ok / 0 | Older protected snapshot; not a restore point; schema-incompatible for probe columns. |

- No clean pre-test snapshot containing all legitimate base data and no test fixture is available. The current DB is modified; the 17:39 backup contains old test fixture; the candidate contains old test fixture; the 16:54:12 backup is partial; 16:54:18 is a separate test DB; before-phase1 has no campaigns/messages/executions.
- The 17:39 backup is the best forensic pre-write snapshot and matches the pre-write data/hash for its DB. It still contains old HTTP7A fixture data, so restoring it is a rollback of the 17:39 write, not restoration of a clean production/test baseline.
- The restore candidate's CampaignExecution table was rebuilt during Gate 2 validation; its rowids/page layout/file hash may differ from the original `27AB064A...` file. Logical data/schema match the pre-test copy, but exact bytes are unavailable.
- Integrity and foreign-key checks were clean for every inspected DB (`check-integrity.cjs`: `INTEGRITY ok`, `FK_CHECK []`). Schema/migration presence differed as noted above.
- Old fixture external dependencies/references are unknown. There is no evidence of media files or external side effects in the inspected DBs (`Media` 0 in recent/backup/current; `GlobalStop` 0; `ProviderState` 0 rows). The old fixture's external effects cannot be proven from SQLite alone.

---

## 6. Data-loss and provenance assessment

- No evidence of legitimate production data loss was found. The replaced and added rows are HTTP7A/control test fixtures; the 1317 base messages are unchanged; non-message counts match the 17:39 backup.
- However, this is a test/development database, and “no legitimate data loss” is based on the absence of legitimate rows, not on a complete legitimate baseline. before-phase1 has zero campaigns/messages/executions, so it cannot establish legitimate application data.
- The 17:39 write changed test fixture provenance:
  - Old fixture rows removed; new fixture rows inserted.
  - Old seven messages remain orphaned; six new messages orphaned; new message 14 referenced.
  - If restoring the candidate/17:39 backup, the old fixture returns and the 7 new messages/new fixture disappear.
  - If keeping current, the new fixture/7 new messages remain, the old fixture is gone, and orphaned messages remain.
  - Neither choice is a clean state; explicit fixture cleanup is required.
- Current `japa.db` lacks `_prisma_migrations`; its schema already matches the corrected end state. This is a migration-provenance/baselining gap, not evidence of data loss.
- No restore/replace was performed. The modified current DB is preserved for forensics. The before-phase1 DB remains unchanged at `FF38FBE4...`.

---

## 7. Recommended resolution

1. **Preserve current and do not restore yet.** Keep `prisma/data/japa.db` at hash `39AE18B6...` as evidence. If any repair/restore is later approved, take a fresh verified backup of the current modified DB first.
2. **Choose the data policy explicitly:**
   - Undo the 17:39 write by restoring the restore candidate or 17:39 backup; accept reintroduction of the old fixture and removal of the 7 new messages/new fixture.
   - Keep current and explicitly clean orphaned/HTTP7A test fixtures and messages; accept that old fixture rows are gone and new fixture/messages remain.
   - Build from a legitimate baseline; none is available from the inspected backups.
3. **Before any restore/repair:**
   - Stop writers/quiesce the app, verify no processes/listeners hold `japa.db`.
   - Take a fresh backup and verify manifest/DB hash/size, `integrity_check`, `foreign_key_check`, key counts, IDs, schema, and migration state.
   - Confirm old fixture dependencies and candidate provenance; inspect candidate before applying.
   - Use a maintenance window, one DB at a time, and keep the current backup until post-restore verification passes.
   - Post-restore verify key table counts/IDs, schema (non-unique `scheduleId`, probe columns), migration/journal state, and app smoke tests on a disposable copy first.
4. **Fix the HTTP test harness before any further test runs:**
   - Prefer explicit `new PrismaClient({ datasources: { db: { url: databaseUrl } } })` and inject/use that client for routes/writes/assertions, as `phase7a-e2e.service.test.ts:265` does.
   - Or set/restore `DATABASE_URL` before static imports via a separate setup/globalSetup, then use `vi.resetModules()`/dynamic imports and rebind the singleton.
   - Guard the actual singleton datasource URL/path, not just the intended temp path.
   - Include `Message` in `resetDatabase()` or isolate messages per test; clean temp DBs/sidecars; log/assert the actual datasource path; run against disposable copies only.
5. **Baseline/migrate only after approval:**
   - After fresh backups and writer quiesce, baseline live DBs with `migrate resolve --applied` for historical migrations as appropriate, apply/no-op #12/#13, and verify `migrate status`/`migrate diff`.
   - before-phase1 needs #13 for probe columns and does not need #12 (zero executions, already non-unique).
   - current needs a journal/baselining step; no DDL is required for its already-corrected schema. Do not run `migrate deploy`/`db push` against protected DBs without approval.
   - Track all migrations/schema in Git; fix stale comments and `test-4-5.cjs:93`; fix `test-5-6.cjs` expectations if still inconsistent.
6. **Do not run app tests/full suite against protected DBs.** Use disposable copies with explicit temporary `DATABASE_URL` and per-file isolation.
7. **Stop and await explicit approval.** Phase 10B.5 has not started. No restore/replace/migration/config/source/Git change should be made until the approved data policy and a fresh backup are in place.

---

## 8. Outstanding uncertainties

- Exact process/actor/PID/user/command for the 17:39:12Z write is not proven; the phase7a HTTP E2E test is the strongest inference from harness/content/timing, but no process/log evidence closes it.
- Exact process/actor for the separate 16:54:13Z old-fixture write is unverified.
- Log/process search is incomplete: `auth-debug.log` is missing; `debug-load.log` was not conclusively searched; `storage/logs` is empty; `apps/server/debug-requests.log` is old (mtime `2026-11-30`) and shows no visible incident matches. No matching processes/listeners now, but that does not prove absence at the incident time. Temp files for the suspected runs are gone; 17:39 temp DB was cleaned up.
- No clean pre-test snapshot containing all legitimate base data is available; old fixture external dependencies/references are unknown; a legitimate production baseline is absent; byte-identical restore is impossible from available copies.
- Current DB lacks `_prisma_migrations`; the exact historical application/provenance is unknown. Baselining is not executed. Gate 2 independent review and Gate 4 post-change review remain pending.
- The 17:39 backup manifest does not include a DB path; hash/size and data matching are strong evidence, not absolute proof of the live file mapping, though the content/mtime/pre-write size match is consistent.
- The restore candidate is not byte-identical and lacks the `_prisma_migrations` journal; its logical data/schema match the pre-test copy, but exact bytes/rowids/page layout may differ.
- 16:54:18 is a separate Control Campaign 6 test DB, not a `japa.db` restore point.

---

## 9. Evidence and commands used

Read-only inspection commands/tools used by this review:

- `node:sqlite` with `readOnly: true` for SELECT/PRAGMA; `inspect-db.cjs` for counts/schema/fixture rows.
- `dump-http7a.cjs` for fixture row dump; `check-message-refs.cjs` for old/new message references.
- `check-integrity.cjs` for `integrity_check`, `foreign_key_check`, ProviderState columns, `_prisma_migrations`, and `CampaignExecution` unique indexes.
- `tar -tzf` for archive contents; `Get-FileHash` for SHA-256; `Get-Content`/source reads for test/schema/migration evidence.
- No restore/replace, `migrate deploy`/`resolve`/`db push`, seed, reset, or protected-DB write was performed by this review. App/full tests were not run during the incident review.

Evidence paths:

- Current DB: `prisma/data/japa.db` (`39AE18B6...`, 442,368 bytes, `17:39:12.327Z`).
- After-tests copy: `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa.db.after-tests.db` (identical hash).
- Pre-test copy: `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-copy.db` (`564574C3...`, 458,752 bytes, 13 migrations).
- Restore candidate: `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-restore-candidate.db` (`8F15F8B2...`, 438,272 bytes, no migrations).
- Older protected snapshot: `prisma/data/japa-before-phase1-20261210-221225.db` (`FF38FBE4...`, 364,544 bytes).
- Backups: `storage/backups/backup-20261223T173910792Z-b7be4e.tar.gz`, `backup-20261223T165412822Z-11c7d2.tar.gz`, `backup-20261223T165418396Z-0f40de.tar.gz`.
- Pending backup metadata: `storage/backups/.activity-backup-pending.json` (pending; next eligible `17:40:12.289Z`).
- Gate 2 report: `PHASE_10B_4R_2_GATE2_DISPOSABLE_VALIDATION.md`.
- Migration repair plan: `PHASE_10B_4R_1_MIGRATION_REPAIR_PLAN.md`.
- Migration/schema audit: `PHASE_10B_4_MIGRATION_SCHEMA_INTEGRITY_AUDIT.md`.

**Conclusion:** The 17:39 write is a real unintended protected-DB mutation caused by the phase7a HTTP E2E harness's global Prisma singleton/temp-DB bug. Its data-level effects are confirmed, and there is no evidence of legitimate production data loss. The restore candidate is a logical pre-write reconstruction but contains the old fixture and is not clean/byte-identical. No restore/replace was performed; stop and await explicit approval before any repair, restore, baselining, or Phase 10B.5 work.

---

## Appendix A — Old/new fixture IDs and statuses

| Fixture | Campaign | Schedule | Executions | Recipients | AuditLogs |
|---|---|---|---|---|---|
| Old (PID 8160) | `cmy0dhbyv001sm29epu12f9ch` | `cmy0dhbz1001um29eljejn1w7` | `cmy0dhbz8001wm29elhaliz4d` (PAUSED), `cmy0dhc0p0022m29el1p8j9u8` (PENDING) | `cmy0dhbze001xm29eb6tera41`, `cmy0dhbzr001ym29ei7dmi2no` | `cmy0dhc0d001zm29es5o63nam` (EXECUTION_PAUSE), `cmy0dhc0y0023m29e0l4puy9k` (EXECUTION_RERUN_FAILED) |
| New (PID 9296) | `cmy0f36j6001rw2o3700sfbzm` | `cmy0f36jf001tw2o3e0oeyymw` | `cmy0f36jn001vw2o3wbzobi47` (PAUSED), `cmy0f36lu0021w2o3s4ml4ijo` (PENDING) | `cmy0f36jw001ww2o38wrmrbwl`, `cmy0f36kd001xw2o34k2taom5` | `cmy0f36lc001yw2o3t54e957k` (EXECUTION_PAUSE), `cmy0f36ma0022w2o3r0abdd2q` (EXECUTION_RERUN_FAILED) |

Child-row statuses: both fixtures have four rows per execution in the pattern FAILED/FAILED/PENDING/PENDING (old exec 1 FAILED/FAILED; old exec 2 PENDING/PENDING; new exec 1 FAILED/FAILED; new exec 2 PENDING/PENDING).

---

## Appendix B — Full hashes and sizes

| Artifact | Size | SHA-256 |
|---|---:|---|
| `prisma/data/japa.db` | 442,368 | `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` |
| `japa.db.after-tests.db` | 442,368 | `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` |
| `japa-copy.db` | 458,752 | `564574C3168490CC5C9144D8D5F775F567A0486890751CEA7AEA36643AB1A679` |
| `japa-restore-candidate.db` | 438,272 | `8F15F8B27369F1C6FBACC9551AAD10610D8E99ADA58A602B81A5480B8D072510` |
| 17:39 backup DB | 438,272 | `6879FDC183BF6E63F2F7823D7AE8FD686071A88DD2F3D3A7DC7C32D416908C25` |
| 16:54:12 backup DB | 438,272 | `27250A3DA6124E43F7FD46614FFE16BFDF1577A16BA7A0D6D56603BB6FE59E31` |
| 16:54:18 backup DB | 278,528 | `0DF8919AF2B1E0F96F2C219751E7F612CE5174365278B4A3F6DFF185BDD4C1CB` |
| before-phase1 DB | 364,544 | `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` |
| 17:39 archive | — | `DCF74A53AA0B3C18017514818B1BB1D2703A872A3F51D30CC34A0D7B46F94B5B` |
| 16:54:12 archive | — | `990395C57CD3A37158BE4763DBCFECE11A9A2DC494AD7A18FD154A9A42757A28` |
| 16:54:18 archive | — | `C7B93DB0DED437B4054AFDD0754F0C6E8377CD3E3E6C7CE231ACD54E71B5C546` |

Prior current hash: `27AB064ACF0718A32E52B86E7B4E5D251C2C75A8843835872F8AE271B55DD4C3` (pre-incident, 442,368 bytes, `16:54:13Z`).

---

## Appendix C — Message reference and fixture timestamps

- Old seven message IDs and references: all 0 Campaign / 0 CampaignExecution / 0 Media.
- New message 14 `cmy0f36iz001pw2o3dj26ijwj`: 1 Campaign / 2 CampaignExecution / 0 Media.
- New messages 1, 2, 3, 5, 8, 9: 0 Campaign / 0 CampaignExecution / 0 Media.
- Old message 14 `cmy0dhbyp001qm29ebn8pnbcx`: 0 Campaign / 0 CampaignExecution / 0 Media.
- Old message creation range: `1798044852443–1798044853201` (`16:54:12.443–13.201Z`).
- New message creation range: `1798047551057–1798047552204` (`17:39:11.057–12.204Z`).
- Old fixture row creation/update range: `1798044853207–1798044853483` (`16:54:13.207–13.483Z`).
- New fixture row creation/update range: `1798047552210–1798047552397` (`17:39:12.210–12.397Z`).

**End of report.**
