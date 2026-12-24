# DATABASE DATA RECONCILIATION MANIFEST

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.5  
**Date:** 2026-12-24 (UTC)

## Scope

This manifest identifies data records and uncertainty in the protected databases and available snapshots. It is planning only. No record was deleted, modified, restored, or replaced.

## Current `japa.db` synthetic fixture

- Campaign: `cmy0f36j6001rw2o3700sfbzm`
- Schedule: `cmy0f36jf001tw2o3e0oeyymw`
- Executions: 2
- Recipients: 2
- Child rows: 4
- Audits: 2
- Created around 2026-12-23 17:39:12Z
- Classification: synthetic HTTP7A fixture, not production data

## Previous fixture in 17:39 backup

- Campaign: `cmy0dhbyv001sm29epu12f9ch`
- Schedule: `cmy0dhbz1001um29eljejn1w7`
- Executions: 2
- Recipients: 2
- Child rows: 4
- Audits: 2
- Classification: previous synthetic HTTP7A fixture
- Backup: `storage/backups/backup-20261223T173910792Z-b7be4e.tar.gz`

## Seven added messages

- The current DB has 1324 messages.
- The 17:39 backup and restore candidate have 1317 messages.
- Difference: 7 messages added by B1–B7 of the HTTP7A suite.
- Classification: synthetic test-created records.

## Orphaned message records

- One old HTTP7A message remains unreferenced after the old fixture campaign metadata was deleted.
- The old message was not deleted by the original `resetDatabase()` logic.
- Classification: orphaned synthetic test record.

## Other uncertain records

- 16:54:12 backup represents a partial Campaign 5 state.
- 16:54:18 backup is a separate Control Campaign 6 test DB.
- before-phase1 DB contains 9 recipients, 1 user, 301 audits, 22 logins, and 2 tags, but zero campaigns, messages, executions, child rows, ProviderState, or GlobalStop rows.
- Root `phase-p-*.db` files and `prisma/phasei-5856.db` are disposable test artifacts with distinct hashes.
- `test-phase-p.db` is a zero-byte placeholder.

## Non-authoritative snapshot status

No candidate is a clean production or pre-test baseline. Every snapshot either contains synthetic fixture data, lacks campaign/message/execution data, lacks schema columns, or is a disposable validation artifact.

## Required handling

- Do not delete, modify, restore, or replace any record based on this manifest.
- Any cleanup must be approved, transactional, copy-first, and verified by row counts, checksums, integrity checks, and foreign-key checks.
- Preserve current `japa.db` and before-phase1 DB as evidence.
- Create fresh backups before any approved reconciliation.

## Unresolved questions

- Whether synthetic fixture rows should be removed or retained for audit.
- Whether orphaned messages should be deleted or retained.
- Whether `japa.db` should become the development/test baseline after reconciliation.
- Whether a clean authoritative snapshot should be created before any live operation.
- Whether any of the 16:54 backups contain data worth preserving.
- Whether the before-phase1 DB has any operational value beyond evidence.
