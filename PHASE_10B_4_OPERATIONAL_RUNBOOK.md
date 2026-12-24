# PHASE 10B.4 OPERATIONAL RUNBOOK

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.5  
**Date:** 2026-12-24 (UTC)

## Purpose

This runbook consolidates the approved-safe preparation and verification sequence for future database reconciliation and migration baselining. It is a planning document only. No operation is authorized by this file.

## 1. Quiescence

1. Stop the API server.
2. Stop the execution worker.
3. Stop the scheduler.
4. Stop backup jobs.
5. Confirm no active SQLite transactions or writes.
6. Confirm no open Prisma clients against protected databases.

## 2. Fresh SQLite backup creation

1. Create a full backup of `prisma/data/japa.db`.
2. Create a full backup of `prisma/data/japa-before-phase1-20261210-221225.db`.
3. Record file path, size, SHA-256, and timestamp for each backup.
4. Store backups outside the protected database directory.
5. Do not overwrite or delete existing evidence backups.

## 3. Hash verification

1. Compute SHA-256 for each protected database.
2. Compare to recorded pre-operation hashes.
3. Abort if any hash differs from the expected value.

## 4. Disposable-copy validation

1. Copy each protected database to a temporary location.
2. Run all planned checks and procedures on the copies only.
3. Verify integrity, foreign keys, row counts, and schema.
4. Do not use protected databases for validation.

## 5. Database-specific baseline procedure

### `japa.db`

1. Validate on a disposable copy.
2. Record migrations #1–#11 as applied.
3. Record #12 and #13 as applied/no-op.
4. Verify `migrate status` reports 13/13 applied.
5. Verify `migrate diff` has no substantive drift.

### before-phase1 database

1. Validate on a disposable copy.
2. Run the two additive `ALTER TABLE` statements from migration #13 on the copy.
3. Record migrations #1–#11 as applied.
4. Record #12 as applied/no-op.
5. Record #13 as applied after the ALTERs.
6. Verify `migrate status`, `migrate diff`, integrity, foreign keys, counts, and checksums.

## 6. Rollback procedure

1. If validation fails before irreversible changes, stop and preserve logs.
2. If a table rebuild or migration fails after destructive steps, restore from the verified fresh backup.
3. Never re-add `UNIQUE` on `scheduleId` where duplicate rows exist.
4. Preserve failed migration rows and logs for forensic review.
5. Document DB hash before and after every operation.

## 7. Post-operation integrity checks

1. `PRAGMA integrity_check` returns `ok`.
2. `PRAGMA foreign_key_check` returns no rows.
3. Row counts match pre-operation values, except approved cleanup changes.
4. Checksums or aggregate row hashes match pre-operation values, except approved cleanup changes.
5. Migration journal contains all 13 migrations as applied.
6. `migrate status` exits 0.
7. `migrate diff` shows no substantive drift.
8. ProviderState has 14 columns including probe columns.
9. `CampaignExecution.scheduleId` is non-unique and indexed.
10. Application smoke tests pass on a disposable copy first.

## 8. Approval gates

The following require explicit approval before execution:

1. Any protected database write.
2. Any restore or replacement.
3. Any migration baseline operation.
4. Any data cleanup or reconciliation.
5. Any Git staging or commit.
6. Any schema comment or documentation correction beyond evidence-supported fixes.
7. Any move from preparation to Phase 10B.5.
