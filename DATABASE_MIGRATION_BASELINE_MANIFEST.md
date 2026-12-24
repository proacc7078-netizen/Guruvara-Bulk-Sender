# DATABASE MIGRATION BASELINE MANIFEST

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.5  
**Date:** 2026-12-24 (UTC)

## Scope

This manifest covers all 13 Prisma migration directories and `migration_lock.toml`. It is a planning artifact only. No migration, baseline, or protected-DB operation was executed.

## Legend

- **Apply**: run the migration's DDL against a database that lacks the effect.
- **Mark applied/no-op**: record the migration as applied without running DDL because the effect already exists.
- **Investigate**: require disposable-copy validation or approval before proceeding.

## Manifest

| # | Migration directory | Expected schema effect | Already in `japa.db` | Already in before-phase1 DB | Required action for `japa.db` | Required action for before-phase1 DB | Evidence |
|---|---|---|---|---|---|---|---|
| 1 | `20260912190343_recipient_schema_update` | Creates User, Recipient, Tag, RecipientTag and uniques | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema and prior read-only inspections |
| 2 | `20260918000000_create_media_message_campaign_tables` | Creates Media, Message, Campaign, CampaignSchedule, CampaignRecipient | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema and prior read-only inspections |
| 3 | `20260919000000_execution_foundation` | Creates CampaignExecution with historical `scheduleId UNIQUE`, plus CampaignExecutionRecipient and indexes | Partially: table exists but `scheduleId` is non-unique | Partially: table exists but `scheduleId` is non-unique | Mark applied/no-op; UNIQUE already corrected by #12 | Mark applied/no-op; UNIQUE already corrected by #12 | Live/before schema inspection; #12 |
| 4 | `20260920000000_scheduler_consumption` | Adds `consumedAt`, `lastAttemptAt`, `lastError` to CampaignSchedule | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 5 | `20260920000100_security_admin_hardening` | Adds `User.lastLoginAt`; creates LoginAttempt and AuditLog | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 6 | `20260930000000_user_roles` | Adds `User.role` with ADMIN/PRO CHECK | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 7 | `20261001120000_user_profile` | Rebuilds User with profile fields and avatar FK | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 8 | `20261126000000_provider_state` | Creates ProviderState and singleton row | Yes, but without probe columns | Yes, without probe columns | Mark applied/no-op | Mark applied/no-op | Schema; #13 adds missing columns |
| 9 | `20261126010000_delivery_safety` | Creates GlobalStop, InFlightRequest, RecipientSuppression, RecipientSendClaim; adds `allowRepeat` | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 10 | `20261130000000_add_missing_phase_c_columns` | Adds `ProviderState.providerAuthFailed` and hold fields to CampaignExecution | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 11 | `20261130000001_add_missing_recipient_execution_columns` | Adds Recipient.lastMessageAt and CampaignExecutionRecipient columns/indexes | Yes | Yes | Mark applied/no-op | Mark applied/no-op | Schema |
| 12 | `20261223000000_remove_execution_schedule_id_unique` | Rebuilds CampaignExecution without UNIQUE on `scheduleId` | Yes, already non-unique | Yes, already non-unique | Mark applied/no-op | Mark applied/no-op | Schema; Gate 2 disposable validation |
| 13 | `20261223010000_add_provider_state_probe_columns` | Adds `breakerProbeOwner` and `breakerProbeEpoch` to ProviderState | Yes | No | Mark applied/no-op | Apply on a copy first, then mark applied | Schema; before-phase1 DDL inspection |

## Database-specific decisions

### `japa.db`

- Already has the end states produced by #12 and #13.
- Has no `_prisma_migrations` table.
- Baseline as all 13 applied, with #12 and #13 recorded as no-op/applied.
- Do not run #12 or #13 DDL.

### before-phase1 database

- Already has the end state produced by #12.
- Lacks the ProviderState probe columns from #13.
- Has no `_prisma_migrations` table.
- Baseline #1–#11 and #12 as applied/no-op; apply #13 DDL on a copy first, then record #13 applied.

## Evidence summary

- `prisma/schema.prisma` defines the current expected end state.
- `prisma/migrations/*/migration.sql` defines historical and corrective DDL.
- Gate 2 disposable validation confirmed empty-chain replay, rebuild behaviour, ALTER behaviour, rollback behaviour, and `migrate status`/`migrate diff` results.
- Read-only database inspections confirmed current column, index, foreign-key, and `_prisma_migrations` states.

## Restrictions

This manifest does not authorize execution. Any baseline operation requires explicit approval, fresh backups, disposable-copy validation, and post-operation verification.
