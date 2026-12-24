# MIGRATION GIT TRACKING MANIFEST

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.5  
**Date:** 2026-12-24 (UTC)

## Scope

This manifest records Git tracking status for all 13 migration directories and `migration_lock.toml`. No staging, commit, reset, or discard was performed.

## Manifest

| # | Migration directory | migration.sql exists | Git status | Intended future inclusion |
|---|---|---|---|---|
| 1 | `20260912190343_recipient_schema_update` | Yes | Tracked | Keep tracked |
| 2 | `20260918000000_create_media_message_campaign_tables` | Yes | Untracked | Track in future approved commit |
| 3 | `20260919000000_execution_foundation` | Yes | Tracked | Keep tracked |
| 4 | `20260920000000_scheduler_consumption` | Yes | Tracked | Keep tracked |
| 5 | `20260920000100_security_admin_hardening` | Yes | Tracked | Keep tracked |
| 6 | `20260930000000_user_roles` | Yes | Tracked | Keep tracked |
| 7 | `20261001120000_user_profile` | Yes | Tracked | Keep tracked |
| 8 | `20261126000000_provider_state` | Yes | Untracked | Track in future approved commit |
| 9 | `20261126010000_delivery_safety` | Yes | Untracked | Track in future approved commit |
| 10 | `20261130000000_add_missing_phase_c_columns` | Yes | Untracked | Track in future approved commit |
| 11 | `20261130000001_add_missing_recipient_execution_columns` | Yes | Untracked | Track in future approved commit |
| 12 | `20261223000000_remove_execution_schedule_id_unique` | Yes | Untracked | Track in future approved commit |
| 13 | `20261223010000_add_provider_state_probe_columns` | Yes | Untracked | Track in future approved commit |
| — | `prisma/migrations/migration_lock.toml` | n/a | Tracked | Keep tracked |

## Summary

- Tracked migration directories: 6.
- Untracked migration directories: 7.
- Total migration directories: 13.
- Lock file: tracked.

## Requirements for future tracking

- Stage only reviewed migration files and the lock file.
- Do not stage unrelated modified, deleted, or untracked files.
- Do not rewrite historical migrations #1–#11.
- Preserve migration SQL bytes after validation; Prisma stores checksums.
- Verify fresh disposable clone `migrate deploy`, `migrate status`, `migrate diff`, `prisma validate`, and typecheck before commit.

## Restrictions

No staging, commit, reset, or discard was performed in this phase.
