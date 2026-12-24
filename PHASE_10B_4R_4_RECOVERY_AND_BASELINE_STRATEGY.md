# PHASE 10B.4R.4 — RECOVERY AND BASELINE STRATEGY

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.4 — Database Recovery and Baseline Strategy  
**Date:** 2026-12-24 (UTC)  
**Status:** Investigation and planning only. No protected database, migration, test, restore, or Git operation was executed.

## 1. Executive recommendation

No available snapshot can serve as an authoritative recovery baseline for either protected database. The current `japa.db` is the most schema-current database but contains synthetic HTTP7A/test-admin fixture data. The 17:39 backup is the best pre-write forensic snapshot but also contains old fixture data and 1317 messages. The before-phase1 database is older, empty of campaign/message/execution data, and lacks ProviderState probe columns.

Recommended strategy: preserve both protected databases as evidence, create fresh verified full backups before any operation, then perform data-preserving, copy-first reconciliation and controlled migration baselining rather than restore/replace. Baseline `japa.db` as already containing migrations #1–#13 (including the two corrective migrations as no-op/applied because its schema already has their end states). Baseline the before-phase1 database as containing #1–#11 plus #13 after adding the two missing ProviderState columns on a copy; #12 is unnecessary there because `scheduleId` is already non-unique and there are zero executions.

## 2. Complete backup inventory

### 2.1 Protected databases

| File | Size | SHA-256 | Last write (UTC) | Provenance |
|---|---:|---|---|---|
| `prisma/data/japa.db` | 442,368 | `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` | 2026-12-23 17:39:12 | Current incident artifact; synthetic HTTP7A fixture; desired end-state schema; no `_prisma_migrations` |
| `prisma/data/japa-before-phase1-20261210-221225.db` | 364,544 | `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` | 2026-12-10 12:13:41 | Older protected snapshot; 9 recipients, 1 user, 301 audits, 22 logins, 2 tags; zero campaigns/messages/executions; no `_prisma_migrations`; lacks probe columns |

### 2.2 Application/activity backups

Backup archives under `storage/backups` are ACTIVITY-kind backups created by the application backup service. They store a SQLite database named `database.sqlite` plus media metadata. Representative candidates:

| Archive | DB size | DB SHA-256 | Created (UTC) | Assessment |
|---|---:|---|---|---|
| `backup-20261223T173910792Z-b7be4e.tar.gz` | 438,272 | `6879FDC183BF6E63F2F7823D7AE8FD686071A88DD2F3D3A7DC7C32D416908C25` | 2026-12-23 17:39:10 | Best pre-17:39 forensic snapshot; old HTTP7A fixture and 1317 messages |
| `backup-20261223T165412822Z-11c7d2.tar.gz` | 438,272 | `27250A3DA6124E43F7FD46614FFE16BFDF1577A16BA7A0D6D56603BB6FE59E31` | 2026-12-23 16:54:12 | Immediately before the 16:54:13 write; partial Campaign 5 state |
| `backup-20261223T165418396Z-0f40de.tar.gz` | 278,528 | `0DF8919AF2B1E0F96F2C219751E7F612CE5174365278B4A3F6DFF185BDD4C1CB` | 2026-12-23 16:54:18 | Separate Control Campaign 6 test DB, not a `japa.db` baseline |
| `backup-20261223T165334624Z-042240.tar.gz` | 434,176 | `5D096CEA72011143A5D08997D6D80309E854C8DF5920B24049DDDA99B657F85` | 2026-12-23 16:53:34 | Earlier activity backup; not a clean baseline |
| `backup-20261224T063728743Z-33c75e.tar.gz` | 278,528 | `E86337DDD14E06A91D19A2B3BF4765D4CE8887FD974EEF224D4DC23BFF4D49F9` | 2026-12-24 06:37:28 | Later small/test DB backup; not a `japa.db` baseline |

Additional older activity backups exist for 16:27–16:41 on 2026-12-23. All are ACTIVITY-kind and lack a migration journal.

### 2.3 Disposable and temporary databases

| File | Size | SHA-256 | Assessment |
|---|---:|---|---|
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-copy.db` | 458,752 | `564574C3168490CC5C9144D8D5F775F567A0486890751CEA7AEA36643AB1A679` | Gate 2 baselined validation copy; old fixture; not a restore candidate |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-restore-candidate.db` | 438,272 | `8F15F8B27369F1C6FBACC9551AAD10610D8E99ADA58A602B81A5480B8D072510` | Logical pre-write reconstruction; no migration journal; not byte-identical |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa.db.after-tests.db` | 442,368 | `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` | Byte-identical to current `japa.db` |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\before-copy.db` | 372,736 | `74BDEAE8DC6E620B1F3BB6FF64EEF52E3E459FAE9D583EC73D341773EE37DD84` | Baseline/ALTER validation copy |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\historical.db` | 299,008 | `9D4152D71E39010105CBCDF91D0EB2B4E954BF722F202B6231CAD2FDDC235536` | Disposable migration-chain validation DB |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\empty.db` | 299,008 | `A3C404D2FCDF86DE6155164D5474BBC665EEF9D5DCADC93F83FBC86351313590` | Empty corrected-chain validation DB |
| `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\rollback-pre.db` / `rollback.db` | 290,816 / 299,008 | `979E3621...` / `C14CC9F2...` | Rollback validation artifacts |
| `prisma/phasei-5856.db` | 278,528 | `ED8DE9046EFAB25B61089C390D7DA9FACF02FE6514C1E352F4420C0AE9A0016E` | Phase-I artifact; not a protected-DB snapshot |
| `phase-p-*.db` (approximately 62 files) | 278,528 each | 62 distinct hashes observed | Disposable phase-P test databases; not authoritative |
| `test-phase-p.db` | 0 | n/a | Empty placeholder; unusable |

## 3. Data classification

### 3.1 Legitimate or intended test data

- The current `japa.db` contains the HTTP7A fixture: Campaign `cmy0f36j6001rw2o3700sfbzm`, Schedule `cmy0f36jf001tw2o3e0oeyymw`, two executions, two recipients, four child rows, and two audits created around 2026-12-23 17:39:12Z.
- The 17:39 backup contains the previous HTTP7A fixture: Campaign `cmy0dhbyv001sm29epu12f9ch`, Schedule `cmy0dhbz1001um29eljejn1w7`, two executions, two recipients, four child rows, and two audits.
- Both fixtures are synthetic test data, not production data.

### 3.2 Synthetic or uncertain data

- Seven messages added by the HTTP7A harness and one unreferenced old message remain in the current DB.
- The 16:54:12 backup represents a partial Campaign 5 state.
- The 16:54:18 backup is a separate Control Campaign 6 test DB.
- The before-phase1 DB has no campaign/message/execution data and therefore cannot represent the current application dataset.

### 3.3 Orphaned records

- The old HTTP7A message from the previous fixture remains unreferenced after `resetDatabase()` deleted the old campaign metadata but not its message.
- The 17:39 write replaced the old fixture with a new fixture while leaving the old message orphaned.
- No evidence indicates production data loss; the effects are test-fixture replacement and orphaned messages.

## 4. Snapshot comparison

| Candidate | Schema state | Data state | Migration journal | Authoritative? |
|---|---|---|---|---|
| `japa.db` | Current end state; non-unique `scheduleId`; probe columns present | Synthetic HTTP7A fixture; 1324 messages | None | No |
| 17:39 backup `b7be4e` | Current end state; non-unique; probe columns present | Old HTTP7A fixture; 1317 messages | None | No |
| Restore candidate | Current end state; non-unique; probe columns present | Old HTTP7A fixture; 1317 messages | None | No |
| `japa-copy.db` | Current end state after validation | Old HTTP7A fixture; 1317 messages | 13 migrations | No |
| before-phase1 DB | Older; non-unique; probe columns absent | 9 recipients, 1 user, 301 audits, 22 logins, 2 tags; zero campaigns/messages/executions | None | No |
| Empty/historical/rollback DBs | Validation artifacts | Disposable | Varies | No |

Differences between current `japa.db` and the 17:39 backup are limited to the seven new messages and the replacement HTTP7A fixture. Non-message table counts otherwise match.

## 5. Authoritative recovery baseline

No snapshot qualifies as an authoritative recovery baseline:

- `japa.db` is the incident artifact and contains synthetic test fixture data.
- The 17:39 backup contains the previous synthetic fixture and is a rollback point, not a clean baseline.
- The restore candidate is a logical reconstruction and is not byte-identical.
- The before-phase1 DB is older, lacks probe columns, and has no campaign/message/execution data.
- Disposable DBs are validation artifacts only.

Therefore, no restore or replacement should be performed based on guesswork. The correct path is data-preserving reconciliation plus controlled baselining.

## 6. Data-preserving reconciliation strategy

1. Stop application, worker, scheduler, and backup jobs before any operation.
2. Create fresh, hash-verified full backups of both protected databases using a consistent SQLite backup method.
3. Test-restore each fresh backup to a disposable copy and verify integrity, foreign keys, counts, and hashes.
4. Preserve the current `japa.db` and before-phase1 DB as evidence; do not overwrite them.
5. Remove or quarantine synthetic HTTP7A fixture rows only through an approved, audited, transactional procedure on a copy first.
6. Reconcile orphaned messages by approved cleanup rules, with row-count and checksum verification.
7. Re-run integrity checks and application smoke tests on the reconciled copy.
8. Only after explicit approval, apply the approved reconciliation to a live copy or production database.

No restore/replacement or direct protected-DB mutation is authorized by this report.

## 7. Migration-baselining procedure

### 7.1 `japa.db`

`japa.db` already reflects the corrected end state:

- `CampaignExecution.scheduleId` is non-unique.
- ProviderState has `breakerProbeOwner`, `breakerProbeEpoch`, and `providerAuthFailed`.
- It has no `_prisma_migrations` table.

Procedure:

1. Create and verify a fresh backup.
2. Validate on a disposable copy first.
3. Record migrations #1–#11 as applied.
4. Record migration #12 as applied/no-op because the UNIQUE is already absent.
5. Record migration #13 as applied/no-op because the probe columns already exist.
6. Verify `migrate status` reports all 13 applied.
7. Verify `migrate diff` shows no substantive drift.
8. Verify `integrity_check`, `foreign_key_check`, row counts, and checksums.

Do not run migration #12 or #13 DDL against `japa.db`.

### 7.2 before-phase1 database

The before-phase1 DB lacks ProviderState probe columns and has no migration journal.

Procedure:

1. Create and verify a fresh backup.
2. Validate on a disposable copy first.
3. Run the two additive `ALTER TABLE` statements from migration #13 on the copy.
4. Record migrations #1–#11 as applied.
5. Record migration #13 as applied after the ALTERs.
6. Record migration #12 as applied/no-op because `scheduleId` is already non-unique and there are zero executions.
7. Verify `migrate status`, `migrate diff`, integrity, foreign keys, counts, and checksums.

Do not replay migrations #1–#11 against existing tables.

## 8. Pre-operation backup and rollback procedures

### 8.1 Pre-operation requirements

- Application, worker, scheduler, and backup jobs stopped.
- No active transactions or writes.
- Fresh full backup with DB path, size, SHA-256, and timestamp recorded.
- Test-restore to a disposable copy.
- Disposable-copy validation passed before any live operation.

### 8.2 Rollback procedure

- If any step fails before irreversible changes, roll back the transaction where applicable.
- If a table rebuild or migration fails after destructive steps, restore from the verified fresh backup.
- Never attempt to re-add `UNIQUE` on `scheduleId` where duplicate rows exist.
- Preserve failed migration rows and logs for forensic review.
- Document the exact DB hash before and after every operation.

## 9. Integrity and verification checks

Required checks after any reconciliation or baselining:

- `PRAGMA integrity_check` returns `ok`.
- `PRAGMA foreign_key_check` returns no rows.
- Row counts for all tables match pre-operation values, except approved cleanup changes.
- Checksums or aggregate row hashes match pre-operation values, except approved cleanup changes.
- Migration journal contains all 13 migrations as applied.
- `migrate status` exits 0 with all migrations applied.
- `migrate diff` shows no substantive schema drift.
- ProviderState has 14 columns including `breakerProbeOwner`, `breakerProbeEpoch`, and `providerAuthFailed`.
- `CampaignExecution.scheduleId` is non-unique and indexed.
- Application smoke tests pass on a disposable copy first.

## 10. Operational risks

- Synthetic fixture data may be mistaken for legitimate production data.
- Orphaned messages may be incorrectly deleted or retained.
- Baseline journal records could mask historical schema drift if not documented.
- Migration #12 is a table rebuild and can fail after `DROP TABLE` if not transactionally safe.
- Migration #13 plain ALTERs are not idempotent.
- Protected DBs have no migration history, so provenance must be documented manually.
- Backup archives are ACTIVITY-kind and may not be byte-identical to the live DB.
- Phase-P and temporary DBs can be mistaken for authoritative snapshots.

## 11. Decisions requiring approval

1. Whether to reconcile or remove synthetic HTTP7A fixture data from `japa.db`.
2. Whether to retain or delete orphaned messages.
3. Whether to adopt `japa.db` as the development/test baseline after reconciliation.
4. Whether to preserve the before-phase1 DB solely as evidence or use it for a separate baseline.
5. Whether to execute the `japa.db` baselining procedure.
6. Whether to execute the before-phase1 ALTER/baselining procedure.
7. Whether to stage and commit all 13 migrations plus `migration_lock.toml`.
8. Whether to correct the stale schema comment at `prisma/schema.prisma:149-151`.
9. Whether to perform any live data cleanup or reconciliation.
10. Whether to defer all live operations until a clean authoritative snapshot is created.

## 12. Confirmations

- No protected database was modified.
- No restore, replacement, migration, seed, reset, or resolve operation was performed.
- No tests were run.
- No Git staging or commits were performed.
- No production application behaviour was changed.
- Phase 10B.5 was not started.
