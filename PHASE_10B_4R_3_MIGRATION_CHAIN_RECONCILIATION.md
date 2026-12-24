# PHASE 10B.4R.3 — MIGRATION CHAIN AND GIT RECONCILIATION

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.3 — Migration Chain and Git Reconciliation  
**Date:** 2026-12-24 (UTC)  
**Status:** Implementation and static inspection complete. No tests, migrations, or protected-DB operations were executed.

## 1. Exact files changed

1. `test-4-5.cjs`
   - Corrected stale check 5 from `scheduleId is unique` to `scheduleId is nullable, non-unique, and indexed`.
   - Assertion now verifies `scheduleId String?`, absence of `@unique`, and `@@index([scheduleId])`.
   - No other test behaviour changed.

2. `PHASE_10B_4R_3_MIGRATION_CHAIN_RECONCILIATION.md`
   - New consolidated report.

No production source, Prisma schema, migration SQL, `.env`, credentials, dependencies, Git metadata, or protected DB was modified.

## 2. Migration inventory and Git tracking status

13 migration directories exist, in chronological order. Historical migrations #1–#11 are preserved and were not rewritten. Migration #12 and #13 are corrective.

| # | Directory | Git tracked | migration.sql present/complete | Type | Schema consistency |
|---|---|---|---|---|---|
| 1 | `20260912190343_recipient_schema_update` | Tracked | Yes / complete | Historical | Consistent |
| 2 | `20260918000000_create_media_message_campaign_tables` | Untracked | Yes / complete | Historical | Consistent |
| 3 | `20260919000000_execution_foundation` | Tracked | Yes / complete | Historical | Intentional drift: `scheduleId TEXT UNIQUE` vs current non-unique schema; corrected by #12 |
| 4 | `20260920000000_scheduler_consumption` | Tracked | Yes / complete | Historical | Consistent |
| 5 | `20260920000100_security_admin_hardening` | Tracked | Yes / complete | Historical | Consistent |
| 6 | `20260930000000_user_roles` | Tracked | Yes / complete | Historical | Consistent |
| 7 | `20261001120000_user_profile` | Tracked | Yes / complete | Historical | Consistent |
| 8 | `20261126000000_provider_state` | Untracked | Yes / complete | Historical | Intentional drift: lacks `breakerProbeOwner`/`breakerProbeEpoch`; corrected by #13 |
| 9 | `20261126010000_delivery_safety` | Untracked | Yes / complete | Historical | Consistent |
| 10 | `20261130000000_add_missing_phase_c_columns` | Untracked | Yes / complete | Historical | Consistent |
| 11 | `20261130000001_add_missing_recipient_execution_columns` | Untracked | Yes / complete | Historical | Consistent |
| 12 | `20261223000000_remove_execution_schedule_id_unique` | Untracked | Yes / complete | Corrective | Consistent with schema |
| 13 | `20261223010000_add_provider_state_probe_columns` | Untracked | Yes / complete | Corrective | Consistent with schema |

Git status currently shows 6 historical migration directories plus `migration_lock.toml` tracked, and 7 migration directories untracked (5 historical + 2 corrective). `migration_lock.toml` declares `provider = "sqlite"` and is tracked.

## 3. Migration #12 / #13 review

### Migration #12 — `20261223000000_remove_execution_schedule_id_unique`

- Purpose: remove the historical `UNIQUE` constraint on `CampaignExecution.scheduleId` so multiple executions can share a schedule.
- Method: SQLite table rebuild, because SQLite cannot drop an inline `UNIQUE`.
- Behaviour reviewed:
  - Creates `new_CampaignExecution` with the same columns, types, defaults, foreign keys, and constraints, but no `UNIQUE` on `scheduleId`.
  - Copies all rows, including all current columns.
  - Drops and renames the table, then recreates the four named non-unique indexes.
  - Uses `PRAGMA foreign_keys = OFF` before `BEGIN`, then `COMMIT`, `PRAGMA foreign_keys = ON`, and `PRAGMA foreign_key_check`.
- Compatibility: matches the current Prisma schema (`scheduleId String?` with `@@index([scheduleId])`) and the application rerun/rerun-failed model.
- Interaction with chain: depends on #1–#11 having created `CampaignExecution` and its related tables. It is forward-only where duplicate `scheduleId` rows exist.
- Residual risk: the pre-drop count/checksum verification is documented as operator/runner responsibility rather than embedded SQL; live baselining must treat `japa.db` as already non-unique and mark the migration applied/no-op rather than rebuild.

### Migration #13 — `20261223010000_add_provider_state_probe_columns`

- Purpose: add `ProviderState.breakerProbeOwner` and `breakerProbeEpoch` required by the current schema and `cooldown.service.ts`.
- Method: two additive `ALTER TABLE` statements.
- Behaviour reviewed:
  - `ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeOwner" TEXT;`
  - `ALTER TABLE "ProviderState" ADD COLUMN "breakerProbeEpoch" INTEGER NOT NULL DEFAULT 0;`
- Compatibility: matches `prisma/schema.prisma`.
- Interaction with chain: depends on #8 having created `ProviderState`; it is additive and non-destructive.
- Residual risk: a plain `ALTER` fails if the columns already exist. Live `japa.db` already has them and must be baselined as applied/no-op; the before-phase1 DB lacks them and needs these ALTERs.

## 4. Stale test assertion correction

`test-4-5.cjs` previously asserted that `scheduleId` is unique, contradicting the current non-unique schema and `test-5-6.cjs`.

Corrected check 5 now asserts:

- `scheduleId` is nullable (`String?`);
- `scheduleId` is not `@unique`;
- `@@index([scheduleId])` exists.

No other test behaviour was changed.

## 5. Remaining migration/schema inconsistencies

- `prisma/schema.prisma:149-151` still contains a stale comment describing the unique `CampaignExecution.scheduleId` row as the hard idempotency guarantee. The field and indexes at lines 185/218 are non-unique. This is a documentation inconsistency only; no schema semantics were changed in this batch.
- Cosmetic `migrate diff` representation differences remain for some named unique indexes and `updatedAt` defaults (`@updatedAt`). These are not functional defects and were deferred.
- Migration #12 relies on external pre-drop verification and runner transaction/PRAGMA behaviour; disposable-copy validation passed, but live application must follow the documented baselining procedure.
- Migration #13 uses plain `ALTER` statements and is not idempotent against databases where the columns already exist.
- No live database baseline, restore, or migration execution was performed.

## 6. Git tracking reconciliation

Required migration files that must eventually be tracked:

- All 13 `migration.sql` files under `prisma/migrations/*`.
- `prisma/migrations/migration_lock.toml`.

Currently untracked migration directories:

- `20260918000000_create_media_message_campaign_tables`
- `20261126000000_provider_state`
- `20261126010000_delivery_safety`
- `20261130000000_add_missing_phase_c_columns`
- `20261130000001_add_missing_recipient_execution_columns`
- `20261223000000_remove_execution_schedule_id_unique`
- `20261223010000_add_provider_state_probe_columns`

No staging, commit, reset, discard, or overwrite of existing user changes was performed.

## 7. Recovery snapshot assessment

### Protected databases

- `prisma/data/japa.db`
  - Current incident artifact.
  - 442,368 bytes.
  - SHA-256: `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1`.
  - Desired end-state schema: non-unique `scheduleId`, ProviderState probe columns present.
  - Contains HTTP7A/test-admin data and two executions sharing one `scheduleId`.
  - No `_prisma_migrations` table.
  - Cannot serve as an authoritative recovery baseline because it is the modified incident artifact and contains synthetic test fixture data.

- `prisma/data/japa-before-phase1-20261210-221225.db`
  - 364,544 bytes.
  - SHA-256: `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A`.
  - Older snapshot: 9 recipients, 1 user, 301 audits, 22 logins, 2 tags, zero campaigns/messages/executions.
  - Non-unique `scheduleId`, but ProviderState lacks `breakerProbeOwner`/`breakerProbeEpoch`.
  - No `_prisma_migrations` table.
  - Cannot serve as an authoritative recovery baseline because it is older, lacks probe columns, and has no campaign/message/execution data.

### Other snapshot/evidence candidates

- `storage/backups/backup-20261223T173910792Z-b7be4e.tar.gz`
  - 438,272-byte DB snapshot, SHA `6879FDC1...`.
  - Best pre-17:39 forensic snapshot.
  - Contains old HTTP7A fixture and 1317 messages.
  - Not a clean pre-test or production baseline.

- `storage/backups/backup-20261223T165412822Z-11c7d2.tar.gz`
  - 438,272-byte DB snapshot, SHA `27250A3D...`.
  - Captured immediately before the 16:54:13 write.
  - Partial Campaign 5 state; not a clean baseline.

- `storage/backups/backup-20261223T165418396Z-0f40de.tar.gz`
  - 278,528-byte DB snapshot, SHA `0DF8919A...`.
  - Separate Control Campaign 6 test DB, not a japa.db baseline.

- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-restore-candidate.db`
  - 438,272-byte logical pre-write reconstruction.
  - No migration journal.
  - CampaignExecution table rebuilt and VACUUMed; not byte-identical to any original.
  - Contains old fixture; not a clean baseline.

- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\japa-copy.db`
  - 458,752-byte Gate 2 validation copy.
  - Contains 13 migrations and the old fixture.
  - Not a restore candidate.

- `C:\Users\DELL\AppData\Local\Temp\kilo\gate2\historical.db`, `empty.db`, `rollback*.db`
  - Disposable migration-chain validation artifacts.
  - Not recovery baselines.

- `phase-p-*.db` and `prisma/phasei-5856.db`
  - Disposable phase-P/test databases, all 278,528 bytes.
  - Not protected-DB snapshots or authoritative baselines.

- `test-phase-p.db`
  - Zero-byte placeholder; unusable.

Conclusion: no available snapshot is both schema-current and free of synthetic test fixture data. No snapshot qualifies as an authoritative recovery baseline without explicit approval and a defined baselining procedure.

## 8. Outstanding risks and decisions requiring approval

1. Live database baselining remains unapproved and must use the documented no-op/baseline procedure, not migration replay or `db push`.
2. The authoritative recovery snapshot remains unresolved; a clean pre-test snapshot containing all legitimate base data is not available.
3. Git tracking of all 13 migrations plus the lock file remains to be staged/committed in a later approved change.
4. The stale schema comment at `prisma/schema.prisma:149-151` remains to be corrected if approved.
5. Cosmetic migration differences remain deferred unless a full schema normalization is approved.
6. Migration #12 pre-drop verification and runner transaction/PRAGMA behaviour remain runner-level risks despite successful disposable-copy validation.
7. Migration #13 is non-idempotent against databases where the columns already exist.

## 9. Confirmations

- Neither protected database was modified during this batch.
  - `prisma/data/japa.db` SHA-256: `39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1` (unchanged).
  - `prisma/data/japa-before-phase1-20261210-221225.db` SHA-256: `FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A` (unchanged).
- No tests were run.
- No migrations were executed.
- No protected database was opened through Prisma.
- No staging, commit, reset, restore, or destructive Git operation was performed.
- Phase 10B.5 was not started.
