# PHASE 10B.4R.2 — GATE 2 DISPOSABLE-COPY VALIDATION

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.2 — Gate 2 disposable-copy validation  
**Parent plan:** `PHASE_10B_4R_1_MIGRATION_REPAIR_PLAN.md`  
**Date:** 2026-12-23 (UTC)  
**Status:** Validation executed on disposable copies and temporary databases. An unintended protected-DB write to `prisma/data/japa.db` occurred during the app smoke tests; it is documented in §2.8, evidence is preserved, and no restore has been performed pending explicit approval. No live baseline was run, and no Git commit/staging/merge was made. Phase 10B.5 was not started.

---

## 1. Scope and safety

This gate implemented the two proposed corrective migrations and validated them on disposable copies/temp DBs:

- `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql`
- `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql`

Safety rules observed:

- All migration/execution tests used temporary DBs under `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\` or `os.tmpdir()`.
- `prisma/data/japa.db` and `prisma/data/japa-before-phase1-20261210-221225.db` were only read (`node:sqlite` with `readOnly: true`, plus read-only `SELECT`/`PRAGMA`) or copied to temp files for the migration work.
- No intentional `migrate deploy`, `migrate resolve`, `ALTER TABLE`, or any write was run against either protected DB. However, the app smoke tests inadvertently wrote to `prisma/data/japa.db`; see §2.8. No restore has been performed.
- No Git staging/commit/merge/reset/checkout/branch change; no schema/source/historical-migration edits; no dependency installs; no `.env`/secret/infra changes.
- The full `test-5-6.cjs` was intentionally not run: it loads `.env`, states that suites share one SQLite database, and therefore targets the configured/protected DB. It must be run later only against a disposable copy or with an explicit temporary `DATABASE_URL` after review.

Protected DB fingerprints at gate start (before the app smoke tests):

| DB | Size | SHA-256 | mtime |
|---|---:|---|---|
| `prisma/data/japa.db` | 442,368 | `27AB064ACF0718A32E52B86E7B4E5D251C2C75A8843835872F8AE271B55DD4C3` | 2026-12-23 22:24:13 +05:30 (16:54:13Z) |
| `prisma/data/japa-before-phase1-20261210-221225.db` | 364,544 | `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` | 2026-12-10 17:43:41 +05:30 |

Both had no `_prisma_migrations` table at gate start. The before DB is unchanged at the end of this gate. `japa.db` changed during the app smoke tests; its post-incident hash is `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` with mtime `2026-12-23 23:09:12 +05:30` (17:39:12Z) and size 442,368. See §2.8 for the diff and the pending restore candidate.

---

## 2. Test matrix and results

### 2.1 Empty corrected chain (#1–#13)

- Created an empty temp DB and ran `prisma migrate deploy` with the full corrected chain.
- Result: **13/13 migrations applied successfully**, including the scheduleId table rebuild and the ProviderState column addition.
- `prisma migrate status`: `Database schema is up to date!`
- `PRAGMA integrity_check`: `ok`; `PRAGMA foreign_key_check`: 0 rows.
- `CampaignExecution`: no UNIQUE on `scheduleId`; the four named indexes exist; PK/foreign keys/defaults match the current schema.
- `ProviderState`: `breakerProbeOwner TEXT` (nullable) and `breakerProbeEpoch INTEGER NOT NULL DEFAULT 0` exist; the singleton row has `NULL`/`0`.
- `prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script` produced only deferred cosmetic differences:
  - `GlobalStop` / `ProviderState` table redefinition for column order/`updatedAt` default representation.
  - `CampaignSchedule_campaignId_key` / `Media_messageId_key` named unique-index vs autoindex representation.
  - No `CampaignExecution` difference.
- These cosmetic items are deferred per the plan; they are not functional defects.

### 2.2 Historical UNIQUE removal and child-row preservation

Used a temp DB built from the historical first 11 migrations (#1–#11), which includes the historical `scheduleId TEXT UNIQUE` and the historical ProviderState without probe columns.

1. Inserted a campaign/schedule/recipient/execution and one `CampaignExecutionRecipient` row.
2. Duplicate insert with the same `scheduleId` **failed as expected**:
   `UNIQUE constraint failed: CampaignExecution.scheduleId`.
3. Applied #12 and #13 with `prisma migrate deploy`.
4. Duplicate insert with the same `scheduleId` **succeeded**.
5. Verification after #12:
   - `CampaignExecution` rows: 2 with the same `scheduleId` (exec-1 and exec-3).
   - `CampaignExecutionRecipient`: 1 row for exec-1, preserved.
   - Indexes: four named non-unique indexes; only the PK autoindex remains unique.
   - `PRAGMA foreign_key_check`: 0 rows; `integrity_check`: `ok`.
   - `prisma migrate status`: up to date.

This directly validates the intended behavior: multiple executions per schedule, no P2002 on rerun inserts, and no child-row cascade loss.

### 2.3 `japa.db` disposable copy — baselining + rebuild

Copied `japa.db` to a temp file (copy hash matched the original), then:

1. Recorded the pre-change state: 2 executions, 4 `CampaignExecutionRecipient` rows, duplicate `scheduleId` n=2, all key table counts/hashes.
2. Ran `prisma migrate resolve --applied` for #1–#11 and #13 (the current-state baselining path; no historical replay).
3. Ran `prisma migrate deploy` for #12 (the scheduleId rebuild).
4. Verified:
   - Counts and per-table SHA-256 row checksums match the original `japa.db` for **all 18 checked tables** (Campaign 1, CampaignSchedule 1, CampaignExecution 2, CampaignExecutionRecipient 4, Recipient 2, User 1, AuditLog 2, LoginAttempt 28, Message 1317, Tag 2, and the zero-row tables).
   - The duplicate `scheduleId` n=2 remains.
   - A third insert with the same `scheduleId` succeeded; cleanup returned the copy to 2 executions / 4 recipient rows.
   - No UNIQUE on `scheduleId`; four named indexes; PK autoindex only; `foreign_key_check` 0; `integrity_check` ok.
   - `prisma migrate status`: up to date.
   - `prisma migrate diff --from-url <copy> --to-schema-datamodel prisma/schema.prisma --script`: empty migration.

This validates both the baselining path and the rebuild on realistic data, including the two existing duplicate executions and their four child rows.

### 2.4 Before-phase1 disposable copy — ProviderState columns

Copied the before-phase1 DB to a temp file (copy hash matched the original), then:

1. Ran `prisma migrate resolve --applied` for #1–#11 and #12 (the before DB already has a non-unique `scheduleId` and zero executions; the rebuild is unnecessary).
2. Ran `prisma migrate deploy` for #13, which added `breakerProbeOwner` and `breakerProbeEpoch`.
3. Verified:
   - Data preserved for all 17 non-ProviderState tables: Recipient 9, User 1, AuditLog 301, LoginAttempt 22, Tag 2, and all other checked tables 0; per-table checksums match the original.
   - `ProviderState` remains 0 rows; the two columns exist with the expected types/defaults.
   - `PRAGMA foreign_key_check`: 0 rows; `integrity_check`: ok.
   - `prisma migrate status`: up to date.
   - `prisma migrate diff --from-url <copy> --to-schema-datamodel prisma/schema.prisma --script`: empty migration.

Note: SQLite `ADD COLUMN` appends the two columns after `updatedAt`, so the physical column order differs from the current schema's order. Prisma reports no schema difference; named queries/column access are order-independent. A table rebuild was not justified for this two-column additive fix.

### 2.5 Failure/rollback test

Used a temp DB built from #1–#11 with the historical UNIQUE and one execution + one child row. Applied a copy of #12 with a deliberately nonexistent column inserted before the `DROP TABLE` step.

- The migration failed with `P3018` / `table new_CampaignExecution has no column named nonexistent`.
- After failure:
  - `CampaignExecution` still had 1 row and the historical UNIQUE autoindex (`sqlite_autoindex_CampaignExecution_2:unique=1:origin=u`).
  - `new_CampaignExecution` did not exist.
  - `CampaignExecutionRecipient` still had 1 row.
  - `foreign_key_check` 0; `integrity_check` ok.
  - The failed migration row had no `finished_at` (not recorded as applied).
- This confirms the migration's explicit `BEGIN`/`COMMIT` rolled back the partial rebuild on failure.

### 2.6 ProviderState probe-column smoke

On the disposable historical DB (which had the pre-#13 singleton row):

- Before: `breakerProbeOwner = NULL`, `breakerProbeEpoch = 0`, `providerAuthFailed = 0`.
- Write/read: `breakerProbeOwner = 'worker-test'`, `breakerProbeEpoch = 1` succeeded and was readable.
- Reset: back to `NULL`/`0`.
- This validates the columns are writable/readable and the defaults are correct on an existing row.

### 2.7 Application smoke tests (all temp DBs)

| Test file | Result |
|---|---|
| `apps/server/src/utils/__tests__/campaignExecution.rerun.test.ts` | 11/11 passed |
| `apps/server/src/services/__tests__/phase7a-e2e.service.test.ts` | 23/23 passed |
| `apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts` | 7/7 passed |
| `apps/server/src/services/__tests__/phase7b-circuit-breaker.test.ts` | 12/12 passed |
| `apps/server/src/services/__tests__/phase8a-provider-auth-recovery.test.ts` | 12/12 passed |

These cover rerun/rerun-failed selection, repeated rerun deduplication, pause, scheduler/consumedAt behavior, circuit-breaker probe ownership/epoch, and provider-auth recovery. The temp-DB tests were designed not to write `japa.db`; however, the phase7a HTTP E2E run coincided with an unintended write to `japa.db` (see §2.8), so the blanket claim that none wrote `japa.db` is superseded.

`npx prisma validate` exits 0.

### 2.8 Unintended `japa.db` write during app smoke tests (incident, restore pending)

During the app smoke tests, `prisma/data/japa.db` was modified. The write occurred at approximately `2026-12-23 23:09:12 +05:30` (17:39:12Z), immediately after the phase7a HTTP E2E test run. The file size remained 442,368 bytes, but its SHA-256 changed from the gate-start `27AB064A...` to `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`.

Diff against the pre-test copy (`gate2\japa-copy.db`, made before the tests and later baselined/#12 for validation) shows the live DB replaced the old HTTP7A fixture with a newer fixture and added seven messages:

- Old fixture (present in the copy, absent from live): Campaign `cmy0dhbyv001sm29epu12f9ch`; Schedule `cmy0dhbz1001um29eljejn1w7`; executions `cmy0dhbz8001wm29elhaliz4d` (PAUSED) and `cmy0dhc0p0022m29el1p8j9u8` (PENDING); recipients `cmy0dhbze001xm29eb6tera41`/`cmy0dhbzr001ym29ei7dmi2no`; 4 `CampaignExecutionRecipient` rows; AuditLogs `cmy0dhc0d001zm29es5o63nam`/`cmy0dhc0y0023m29e0l4puy9k`.
- New fixture (present in live, absent from the copy), created around 17:39:12Z: Campaign `cmy0f36j6001rw2o3700sfbzm`; Schedule `cmy0f36jf001tw2o3e0oeyymw`; executions `cmy0f36jn001vw2o3wbzobi47` (PAUSED) and `cmy0f36lu0021w2o3s4ml4ijo` (PENDING); recipients `cmy0f36jw001ww2o38wrmrbwl`/`cmy0f36kd001xw2o34k2taom5`; 4 child rows; AuditLogs `cmy0f36lc001yw2o3t54e957k`/`cmy0f36ma0022w2o3r0abdd2q`.
- Message count: 1317 (pre-test/copy) -> 1324 (live). The seven new rows are HTTP7A Messages 1, 2, 3, 5, 8, 9, and 14. LoginAttempt (28), User (1), and Tag (2) counts/rows are unchanged. The old campaign's message row may remain; the campaign/execution/recipient/audit rows were replaced.
- The exact writing process/actor is not proven. The phase7a HTTP E2E output showed a temp DB and its guard passed, but the mtime and new fixture content align with that test run. Do not attribute further without logs.

Evidence preserved:

- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa.db.after-tests.db` — copy of the modified live DB, SHA-256 `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`.
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-copy.db` — pre-test data copy, baselined + #12 for validation (contains the old fixture).
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-restore-candidate.db` — derived from `japa-copy.db` with `_prisma_migrations` dropped and VACUUM-compacted (438,272 bytes, SHA-256 `8F15F8B27369F1C6FBACC9551AAD10610D8E99ADA58A602B81A5480B8D072510`). Verified: no journal, no UNIQUE on `scheduleId`, 2 executions with duplicate `scheduleId` n=2, 4 child rows, 2 recipients, 1 campaign, 1 schedule, 2 audit logs, 28 login attempts, 1317 messages, 0 ProviderState/GlobalStop, `integrity_check` ok, `foreign_key_check` 0, and key table hashes matching the pre-test copy.

No restore has been performed. `prisma/data/japa.db` is still the modified version (`39AE18B6...`). The before-phase1 DB is untouched (`FF38FBE4...`).

Proposed restore (requires explicit approval): back up the current modified japa.db, replace it with `japa-restore-candidate.db`, then verify counts/IDs/schema and start the app/read-only checks. The candidate's CampaignExecution table was rebuilt for validation, so its rowids/page layout (and therefore the exact file hash) may differ from the original `27AB064A...` file; the logical pre-test data/schema is restored. The exact original bytes are not available; the activity backups are not verified live backups. Do not restore without approval.

---

## 3. Findings

- The corrected migration chain is reproducible from empty and preserves data through the rebuild.
- The historical UNIQUE is removed without data loss; duplicate `scheduleId` inserts succeed; child rows and FKs remain valid.
- The `japa.db` and before-phase1 copies can be baselined with `migrate resolve --applied` for historical migrations, then only the real delta is run/no-op'd; `migrate status` and `migrate diff` are clean on the copies.
- The scheduleId rebuild is transactional and rolls back correctly on failure.
- The ProviderState additive migration works on a database missing the columns and preserves existing rows/defaults.
- The current application test suite relevant to rerun, pause, scheduler, circuit breaker, and provider auth passes against the repaired schema.
- A process/safety incident occurred: the app smoke tests wrote to the protected `japa.db` (§2.8). The migration/schema findings remain valid, but the protected DB is not in its gate-start state and restore is pending approval.

No new functional defect was found. The remaining risks are the process/safety incident above, the unverified 16:54:13Z write attribution, unresolved live baselining approval/fresh backups, deferred cosmetic diff residuals, and the need for independent Gate 2/Gate 4 review.

---

## 4. Caveats and next steps

- This is implementation-side validation, not independent review. Gate 2 independent verification and Gate 4 post-change review are still required.
- `test-5-6.cjs` was not run because it shares the configured/protected DB; run it later against a disposable copy with an explicit temp `DATABASE_URL`.
- The 16:54:13Z `japa.db` write attribution remains unverified. Separately, the app smoke tests inadvertently wrote `japa.db` at ~17:39:12Z (§2.8); the modified DB is preserved as evidence, and restore from `japa-restore-candidate.db` is pending explicit approval. Do not replace `prisma/data/japa.db` without approval; the candidate is logically equivalent but not byte-identical to the original because its CampaignExecution table was rebuilt.
- The two corrective migrations are new untracked files. Git tracking/merge of all migrations and the schema remains a separate approved step.
- Live baselining/repair (Gate 3) still requires fresh verified backups, writer quiesce, a maintenance window, explicit approval, one DB at a time, and post-verification. Do not run `migrate deploy`/`resolve`/`db push` against the protected DBs yet.
- Phase 10B.5 has not started.

---

## Appendix A — Reproduction artifacts

Temporary files (disposable, outside the workspace):

- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\empty.db` — full #1–#13 chain.
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\historical.db` — #1–#11 plus #12/#13, with duplicate-scheduleId fixture.
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-copy.db` — baselined `japa.db` copy plus #12.
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\before-copy.db` — baselined before-phase1 copy plus #13.
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\rollback-pre.db` — pre-#12 UNIQUE copy plus a deliberately failing migration.
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa.db.after-tests.db` — evidence copy of the modified live DB after the unintended smoke-test write (SHA-256 `39AE18B6...`).
- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-restore-candidate.db` — pre-test data candidate derived from `japa-copy.db` with `_prisma_migrations` dropped; verified counts/IDs/schema, no journal, integrity/FK clean. Not yet applied to `prisma/data/japa.db`.
- Helper scripts: `inspect-db.mjs`, `seed-test.mjs`, `test-insert-copy.mjs`, `table-checksum.mjs`, `check-rollback.mjs`, `check-journal.mjs`, `provider-smoke.mjs`, `diff-tables.mjs`, `make-restore-candidate.mjs`.

Key verification commands used (with `DATABASE_URL` pointed only at temp paths):

```powershell
npx prisma migrate deploy
npx prisma migrate status
npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script
npx prisma migrate diff --from-url <temp-db> --to-schema-datamodel prisma/schema.prisma --script
npx prisma migrate resolve --applied <migration>
```

No intentional Prisma writing command in this gate used a protected DB path. The unintended `japa.db` write came from the app smoke-test process and is documented in §2.8; no restore has been performed.