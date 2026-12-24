# PHASE 10B.4R.11 — CONTROLLED RELEASE CHANGE-SET PROPOSAL

**Project:** Japa Message CMS  
**Workspace:** `C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final`  
**Phase:** 10B.4R.11  
**Branch:** `fix/openwa-reliability-recovery-20261126`  
**Current HEAD:** `17241a43d7bd943a129a3c3b573db9a0a0799b1f`  
**Date:** 2026-12-24 (UTC)  
**Status:** Planning and verification only. Read-only. No staging, commit, modification, deletion, test, migration, or database operation performed.

---

## 1. Consolidated previous findings

Previous phases confirmed:

- R.7: 133 worktree entries, 42 modified, 1 deleted (`provider.ts`), 91 untracked, 0 staged.
- R.8: All 13 migration directories present; 7 untracked; clean-checkout reproducibility not established.
- R.9: Untracked safety/recovery services are referenced by modified production source; `provider.ts` deleted intentionally per current references; replacement functionality exists.
- R.10: Runtime dependency map verified; `provider.ts` deletion leaves no missing runtime reference; `whatsAppTypes.ts` uncertain relevance; `test-5-6.cjs` excluded from validation.
- DATABASE_MIGRATION_BASELINE_MANIFEST.md: all 13 migrations accounted for; #12/#13 already reflected in `japa.db`; #13 missing columns in before-phase1 DB.
- MIGRATION_GIT_TRACKING_MANIFEST.md: 6 migration directories tracked, 7 untracked, `migration_lock.toml` tracked.

---

## 2. Proposed release file list

### A. Required production source (modified tracked)

| File | Status | Reason | Dependency | Phase/Finding |
|---|---|---|---|---|
| `.env.example` | Modified | Config template reference | N/A | Recovery env hygiene |
| `apps/server/src/controllers/campaignAudience.controller.ts` | Modified | Audience/recovery controller | Controller routes | R.9/R.10 |
| `apps/server/src/controllers/campaignExecution.controller.ts` | Modified | Execution create/rerun/cancel lifecycle | Services, DB | R.9/R.10 |
| `apps/server/src/controllers/campaigns.controller.ts` | Modified | Campaign CRUD | Services | R.9/R.10 |
| `apps/server/src/controllers/dashboard.controller.ts` | Modified | Dashboard data | Services | R.9/R.10 |
| `apps/server/src/controllers/recipients.controller.ts` | Modified | Recipient management | Services | R.9/R.10 |
| `apps/server/src/controllers/tags.controller.ts` | Modified | Tag management | Services | R.9/R.10 |
| `apps/server/src/controllers/webhook.controller.ts` | Modified | WhatsApp webhook | Delivery services | R.9/R.10 |
| `apps/server/src/controllers/whatsapp.controller.ts` | Modified | Provider test-send/status | Provider config | R.9/R.10 |
| `apps/server/src/index.ts` | Modified | Server entry | All services | R.9/R.10 |
| `apps/server/src/routes/campaigns.routes.ts` | Modified | Campaign route wiring | Controllers | R.9/R.10 |
| `apps/server/src/services/audit.service.ts` | Modified | Audit logging | DB | R.9/R.10 |
| `apps/server/src/services/backup/backup.scheduler.ts` | Modified | Backup scheduling | Backup service | R.9/R.10 |
| `apps/server/src/services/backup/backup.service.ts` | Modified | Backup/restore core | DB, files | R.9/R.10 |
| `apps/server/src/services/backup/backup.types.ts` | Modified | Backup type definitions | Backup service | R.9/R.10 |
| `apps/server/src/services/campaignDelete.service.ts` | Modified | Campaign deletion safety | Execution/DB | R.9/R.10 |
| `apps/server/src/services/campaignScheduler.service.ts` | Modified | Scheduler lifecycle | Execution/DB | R.9/R.10 |
| `apps/server/src/services/executionDelivery.service.ts` | Modified | Delivery execution | Delivery gate/provider | R.9/R.10 |
| `apps/server/src/services/executionQueueWorker.ts` | Modified | Execution queue | Execution/DB | R.9/R.10 |
| `apps/server/src/services/publicMedia.service.ts` | Modified | Public media access | Media/DB | R.9/R.10 |
| `apps/server/src/services/recipientDelete.service.ts` | Modified | Recipient deletion | DB | R.9/R.10 |
| `apps/server/src/services/whatsapp/OpenWAWhatsAppAdapter.ts` | Modified | OpenWA provider adapter | Provider config | R.9/R.10 |
| `apps/server/src/services/whatsapp/UnconfiguredWhatsAppAdapter.ts` | Modified | Unconfigured placeholder adapter | Provider config | R.9/R.10 |
| `apps/server/src/services/whatsapp/config.ts` | Modified | Provider config registry | Provider adapters | R.9/R.10 |
| `apps/server/src/services/whatsapp/types.ts` | Modified | Provider type definitions | Provider config | R.9/R.10 |
| `apps/server/src/services/whatsapp/whatsappWebhook.service.ts` | Modified | Webhook handling | Provider/DB | R.9/R.10 |
| `apps/server/src/utils/campaignExecution.util.ts` | Modified | Execution utility/transitions | Controllers/worker | R.9/R.10 |
| `apps/web/src/App.tsx` | Modified | Web root | Routes | R.9/R.10 |
| `apps/web/src/components/Sidebar.tsx` | Modified | Navigation | Web routes | R.9/R.10 |
| `apps/web/src/pages/Dashboard.tsx` | Modified | Dashboard UI | API | R.9/R.10 |
| `apps/web/vite.config.ts` | Modified | Web build config | Vite | R.10 |

### B. Required safety and recovery services (untracked)

| File | Status | Reason | Dependency | Phase/Finding |
|---|---|---|---|---|
| `apps/server/src/controllers/campaignSafety.controller.ts` | Untracked | Safety/allow-repeat execution | Routes/controllers | R.9/R.10 |
| `apps/server/src/controllers/safety.controller.ts` | Untracked | Safety API | Routes | R.9/R.10 |
| `apps/server/src/middleware/restoreGuard.middleware.ts` | Untracked | Restore guard middleware | Routes | R.9/R.10 |
| `apps/server/src/routes/safety.routes.ts` | Untracked | Safety route wiring | Controllers | R.9/R.10 |
| `apps/server/src/services/backup/backup.activity.ts` | Untracked | Backup activity logging | Backup service | R.9/R.10 |
| `apps/server/src/services/backup/restoreGuard.service.ts` | Untracked | Restore guard service | Backup/restore | R.9/R.10 |
| `apps/server/src/services/campaignProtection.service.ts` | Untracked | Campaign protection | Delivery gate | R.9/R.10 |
| `apps/server/src/services/cooldown.service.ts` | Untracked | Cooldown/breaker state | ProviderState/DB | R.9/R.10 |
| `apps/server/src/services/deliveryGate.service.ts` | Untracked | Delivery consent/duplicate gate | Execution/ProviderState | R.9/R.10 |
| `apps/server/src/services/globalStop.service.ts` | Untracked | Global stop state | Delivery gate | R.9/R.10 |
| `apps/server/src/services/providerHealth.service.ts` | Untracked | Provider health monitoring | Provider config | R.9/R.10 |
| `apps/server/src/services/whatsapp/mockWhatsAppAdapter.ts` | Untracked | Mock OpenWA adapter (test) | Tests | R.9/R.10 |
| `apps/server/src/services/whatsapp/whatsAppTypes.ts` | Untracked | Provider type definitions | Uncertain | R.10 UNCERTAIN |
| `apps/server/src/utils/istDeadline.util.ts` | Untracked | IST deadline logic | Scheduler/worker | R.9/R.10 |
| `apps/server/src/utils/recipientStateMachine.ts` | Untracked | Recipient state transitions | Delivery worker | R.9/R.10 |
| `apps/web/src/pages/Safety.tsx` | Untracked | Safety UI page | API routes | R.9/R.10 |

### C. Required schema and all 13 migrations

| File/Directory | Status | Reason | Dependency | Phase/Finding |
|---|---|---|---|---|
| `prisma/schema.prisma` | Modified | Schema definition with corrected comment | All migrations | R.3/R.4/R.9/R.10 |
| `prisma/migrations/20260912190343_recipient_schema_update/migration.sql` | Tracked | Migration #1 | Schema | Migration baseline |
| `prisma/migrations/20260918000000_create_media_message_campaign_tables/migration.sql` | Untracked | Migration #2 | Schema | Migration baseline |
| `prisma/migrations/20260919000000_execution_foundation/migration.sql` | Tracked | Migration #3 | Schema | Migration baseline |
| `prisma/migrations/20260920000000_scheduler_consumption/migration.sql` | Tracked | Migration #4 | Schema | Migration baseline |
| `prisma/migrations/20260920000100_security_admin_hardening/migration.sql` | Tracked | Migration #5 | Schema | Migration baseline |
| `prisma/migrations/20260930000000_user_roles/migration.sql` | Tracked | Migration #6 | Schema | Migration baseline |
| `prisma/migrations/20261001120000_user_profile/migration.sql` | Tracked | Migration #7 | Schema | Migration baseline |
| `prisma/migrations/20261126000000_provider_state/migration.sql` | Untracked | Migration #8 | Schema | Migration baseline |
| `prisma/migrations/20261126010000_delivery_safety/migration.sql` | Untracked | Migration #9 | Schema | Migration baseline |
| `prisma/migrations/20261130000000_add_missing_phase_c_columns/migration.sql` | Untracked | Migration #10 | Schema | Migration baseline |
| `prisma/migrations/20261130000001_add_missing_recipient_execution_columns/migration.sql` | Untracked | Migration #11 | Schema | Migration baseline |
| `prisma/migrations/20261223000000_remove_execution_schedule_id_unique/migration.sql` | Untracked | Migration #12 | Schema | R.3/R.4/R.5 |
| `prisma/migrations/20261223010000_add_provider_state_probe_columns/migration.sql` | Untracked | Migration #13 | Schema | R.3/R.4/R.5 |
| `prisma/migrations/migration_lock.toml` | Tracked | Prisma lock, provider=sqlite | Migrations | Migration baseline |

### D. Required build and runtime configuration

| File | Status | Reason | Dependency | Phase/Finding |
|---|---|---|---|---|
| `package.json` | Modified | Server/package manifest | Node install | R.10 |
| `package-lock.json` | Modified | Locked dependencies | package.json | R.10 |
| `docs/deployment/production.env.example` | Modified | Production env template | Runtime | R.10 |
| `docs/deployment/runbook-deploy.md` | Modified | Deploy runbook | Deployment | R.10 |

Required but already tracked/modified build configuration (verified present, not included for modification):
- `apps/server/tsconfig.json`, `apps/web/tsconfig.json`, `apps/web/vite.config.ts`, `apps/server/vitest.config.ts`, `apps/server/vitest.setup.ts`

### E. Required test files

| File | Status | Reason | Dependency | Phase/Finding |
|---|---|---|---|---|
| `test-4-5.cjs` | Modified | Stale `scheduleId` assertion corrected | Schema source | R.3/R.4/R.6 |
| `apps/server/src/controllers/__tests__/` | Untracked | Execution HTTP/service tests | Disposable DB | R.6 |
| `apps/server/src/services/__tests__/` | Untracked | Rerun, circuit breaker, provider auth tests | Disposable DB | R.6 |
| `apps/server/src/utils/__tests__/` | Untracked | Rerun/markExecutionRunning tests | Disposable DB | R.6 |
| `apps/server/src/services/whatsapp/__tests__/` | Untracked | Provider tests | Mock adapter | R.6 |
| `tests/` | Untracked | Additional test suites | Disposable DB | R.6 |

Excluded: `test-5-6.cjs` (not provably isolated; may write to configured DB).

### F. Required operational documentation and audit evidence

| File | Status | Reason | Dependency | Phase/Finding |
|---|---|---|---|---|
| `PHASE_10B_4R_3_MIGRATION_CHAIN_RECONCILIATION.md` | Untracked | Migration reconciliation report | Prior phases | R.3 |
| `PHASE_10B_4R_4_RECOVERY_AND_BASELINE_STRATEGY.md` | Untracked | Recovery/baseline strategy | Prior phases | R.4 |
| `PHASE_10B_4R_5_FINAL_RECONCILIATION_PREPARATION.md` | Untracked | Final preparation report | Prior phases | R.5 |
| `PHASE_10B_4R_6_CONSOLIDATED_VALIDATION.md` | Untracked | Consolidated validation report | Prior phases | R.6 |
| `PHASE_10B_4R_7_FINAL_GIT_RELEASE_INVENTORY.md` | Untracked | Git/release inventory | Prior phases | R.7 |
| `PHASE_10B_4R_8_WORKTREE_OWNERSHIP_RECONCILIATION.md` | Untracked | Worktree ownership | Prior phases | R.8 |
| `PHASE_10B_4R_9_SOURCE_CHANGE_PROVENANCE_AUDIT.md` | Untracked | Provenance audit | Prior phases | R.9 |
| `PHASE_10B_4R_10_RUNTIME_DEPENDENCY_RELEASE_SCOPE.md` | Untracked | Runtime dependency scope | Prior phases | R.10 |
| `DATABASE_MIGRATION_BASELINE_MANIFEST.md` | Untracked | Migration baseline manifest | Prior phases | R.5 |
| `DATABASE_DATA_RECONCILIATION_MANIFEST.md` | Untracked | Data reconciliation manifest | Prior phases | R.5 |
| `MIGRATION_GIT_TRACKING_MANIFEST.md` | Untracked | Git tracking manifest | Prior phases | R.5 |
| `PHASE_10B_4_OPERATIONAL_RUNBOOK.md` | Untracked | Operational runbook | Prior phases | R.5 |

---

## 3. Proposed exclusion list

Do not delete; retain pending review/approval:

| Category | Examples |
|---|---|
| Temporary databases | `prisma/phasei-5856.db`, `phase-p-*.db`, `test-phase-p.db`, `prisma/data/*.db` |
| Logs | `vitest-output.txt`, `tsc-output.txt` |
| Archives/ZIP | `executionQueueWorker-recovered-fixed.zip`, backup `.tar.gz` under `storage/backups` |
| Recovery backups | `*recovery-backup-*` files, `prisma/schema.prisma.allowRepeat-backup2`, `prisma/schema.prisma.recovery-backup-*` |
| Intermediate replacement files | `Dashboard.tsx.replacement`, `Dashboard.updated.tsx`, `campaignSafety.controller.ts.recovery-backup-*` |
| Experimental scripts | `test-resolve.cjs`, `apps/server/test-l-db.mjs`, `apps/server/test_xlsx.cjs`, `apps/web/test_xlsx.cjs`, `phase-p-server.mjs`, `phase-p-test.mts` |
| Unrelated historical documents | Older PHASE_10B_* reports not in recovery scope, INSTALL.txt, README (existing) |
| Other debris | `prisma/apps/`, `prisma/INSTALL.txt`, `prisma/TEST_RESULTS.txt` |

Uncertain files (retain, user decision): `whatsAppTypes.ts`, `apps/server/src/services/whatsapp/__tests__/` contents, `apps/server/src/controllers/__tests__/` contents, `apps/server/src/services/__tests__/` contents, `apps/server/src/utils/__tests__/` contents, `apps/server/src/services/whatsapp/mockWhatsAppAdapter.ts`.

---

## 4. Release consistency validation

- Every required production import reviewed in R.9/R.10 resolves to an included file or an untracked file already proposed for inclusion.
- Every migration directory (#1–#13) is included.
- `migration_lock.toml` (tracked) is included.
- `prisma/schema.prisma` (modified) is included.
- Package manifests (`package.json`, `package-lock.json`) and build config are included.
- Tests reference disposable DBs and isolated clients (per R.6); no test in the required list writes to protected DBs.
- No required file is accidentally excluded based on current evidence.

Remaining consistency risk: `whatsAppTypes.ts` has no direct references found; classify as uncertain until import/type-resolution is confirmed.

---

## 5. Migration inventory (from DATABASE_MIGRATION_BASELINE_MANIFEST.md)

| # | Directory | Git status | Action for release |
|---|---|---|---|
| 1 | `20260912190343_recipient_schema_update` | Tracked | Include |
| 2 | `20260918000000_create_media_message_campaign_tables` | Untracked | Include |
| 3 | `20260919000000_execution_foundation` | Tracked | Include (do not edit) |
| 4 | `20260920000000_scheduler_consumption` | Tracked | Include |
| 5 | `20260920000100_security_admin_hardening` | Tracked | Include |
| 6 | `20260930000000_user_roles` | Tracked | Include |
| 7 | `20261001120000_user_profile` | Tracked | Include |
| 8 | `20261126000000_provider_state` | Untracked | Include |
| 9 | `20261126010000_delivery_safety` | Untracked | Include |
| 10 | `20261130000000_add_missing_phase_c_columns` | Untracked | Include |
| 11 | `20261130000001_add_missing_recipient_execution_columns` | Untracked | Include |
| 12 | `20261223000000_remove_execution_schedule_id_unique` | Untracked | Include |
| 13 | `20261223010000_add_provider_state_probe_columns` | Untracked | Include |
| — | `prisma/migrations/migration_lock.toml` | Tracked | Include |

Provider confirmed: `sqlite`.

---

## 6. Git status summary

- Branch: `fix/openwa-reliability-recovery-20261126`
- HEAD: `17241a43d7bd943a129a3c3b573db9a0a0799b1f`
- Worktree entries: 133
- Modified: 42
- Deleted: 1 (`apps/server/src/services/whatsapp/provider.ts`)
- Untracked: 91
- Staged: 0

---

## 7. Outstanding decisions (require explicit user approval)

1. Confirm all 42 modified files belong to recovery release.
2. Confirm deletion of `provider.ts` is intentional; verify no runtime consumer remains.
3. Confirm `whatsAppTypes.ts` relevance (no direct references found).
4. Decide whether untracked safety/recovery source files are active production code or experimental.
5. Decide whether `test-5-6.cjs` should be made isolation-safe or retained as excluded.
6. Decide whether recovery backup/replacement files should be preserved or removed post-review.
7. Approve staging/commit scope (exclude temporary/generated artifacts).
8. Approve live database baselining if required.
9. Resolve pre-existing `git diff --check` whitespace finding (unrelated to recovery).
10. Approve migration to Phase 10B.5.

---

## 8. Risk assessment

| Risk | Severity | Mitigation |
|---|---|---|
| Untracked migrations missing from clean checkout | High | Stage all 13 + lock before release |
| Uncertain file ownership | Medium | Retain uncertain files; user review |
| Deleted `provider.ts` runtime gap | Low | No current references; replacement exists |
| `test-5-6.cjs` non-isolation | Medium | Exclude from release tests until fixed |
| No authoritative recovery snapshot | High | Do not baseline live DB without approval |
| Pre-existing whitespace finding | Low | Unrelated; defer or separate commit |

---

## 9. Approval checklist

- [ ] Required production source list approved
- [ ] Required safety/recovery services list approved
- [ ] All 13 migrations + lock file approved for tracking
- [ ] Schema comment correction approved
- [ ] `test-4-5.cjs` assertion correction approved
- [ ] Exclusion list approved (nothing deleted)
- [ ] Uncertain files classified or deferred
- [ ] Deleted `provider.ts` confirmed intentional
- [ ] Release blockers acknowledged
- [ ] Approval to proceed to authorised staging/commit phase

---

## 10. Recommended staging sequence (for later authorised phase)

1. Stage all 13 migration directories and `migration_lock.toml`.
2. Stage `prisma/schema.prisma` and `test-4-5.cjs`.
3. Stage verified required production source files.
4. Stage verified untracked safety/recovery service files.
5. Stage required test files (excluding `test-5-6.cjs`).
6. Stage required operational documentation and audit evidence.
7. Stage `package.json`, `package-lock.json`, `.env.example`, deployment docs.
8. Review staged set; do not commit until approval.
9. Commit as a single recovery change-set on `fix/openwa-reliability-recovery-20261126`.

---

## 11. Confirmations

- Read-only planning only.
- No files modified, staged, committed, deleted, renamed, or moved.
- No tests, builds, migrations, or database operations executed.
- No protected database opened in writable mode.
- No secrets or dependencies changed.
- Phase 10B.5 not started.
