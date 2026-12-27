# PHASE 10B.3 — P1 Remediation

## 1. Root cause of each defect

### Issue 1 — Execution lifecycle transition
`markExecutionRunning()` (campaignExecution.util.ts) only issued `updateMany where status='PAUSED'`. `ensureExecutionRunning()` (executionQueueWorker.ts) called it for PENDING executions, so the update matched 0 rows and threw "Cannot transition from PENDING to RUNNING"; the worker caught it and returned false, leaving PENDING executions never dispatched (worker only selects RUNNING parents).

Correction (10B.3I): the pre-fix wording above is historical. The worker now selects due RUNNING+PENDING parents and calls `ensureExecutionRunning`, which promotes PENDING→RUNNING before claim/send; a batch is skipped if promotion is refused. The production path is covered by `pendingExecutionLifecycle.integration.test.ts` (7/7).

### Issue 2 — Missing route role authorization
`campaigns.routes.ts` registered `POST /`, `POST /:id/execution`, `POST /:id/execution/rerun`, `POST /:id/execution/cancel` with only `requireAuth` (router-level), no `requireRole`. Any authenticated user (including non-admin) could perform these operational/destructive actions.

### Issue 3 — allowRepeatExecution route
Controller `allowRepeatExecution` (campaignSafety.controller.ts) exists with admin guard + confirm + audit, but was never mounted in campaigns.routes.ts → unreachable via HTTP. Determined intended (admin-gated repeat authorization); mounted it.

## 2. Exact files modified
- `apps/server/src/utils/campaignExecution.util.ts` — `markExecutionRunning` now handles PAUSED→RUNNING (resume, preserve startedAt) and PENDING→RUNNING (initial startup, set startedAt if null); atomic conditional updates; rejects other states.
- `apps/server/src/routes/campaigns.routes.ts` — added `requireRole` guards to createCampaign, createExecution, rerunExecution, cancelExecutionRoute; mounted allowRepeatExecution route (ADMIN).

## 3. Implementation details
- markExecutionRunning: two sequential atomic `updateMany` (PAUSED first, then PENDING), each status-scoped; startedAt set only when null; throws "Cannot transition from {status} to RUNNING" for invalid states.
- Role matrix: createCampaign/createExecution/rerunExecution → ADMIN,PRO; cancelExecution → ADMIN; allowRepeatExecution → ADMIN; existing guards unchanged (pause ADMIN,PRO; resume/stop/rerun-failed/send ADMIN,PRO where applicable).

## 4. Role authorization matrix
| Route | Before | After |
|---|---|---|
| POST / | auth only | ADMIN, PRO |
| POST /:id/execution | auth only | ADMIN, PRO |
| POST /:id/execution/rerun | auth only | ADMIN, PRO |
| POST /:id/execution/cancel | auth only | ADMIN |
| POST /:id/execution/:executionId/allow-repeat | (unmounted) | ADMIN (newly mounted) |

## 5. Tests
- No new dedicated test files added in this pass. Existing unified suite (including adapted crashRecovery/rerunFailed/mockCampaignWorker and publicMediaUrl tests) covers lifecycle and delivery safety. Dedicated lifecycle transition and route-authorization HTTP tests are a remaining item.
- Full unified suite: 31 files, 400 tests, all passed, 234.82s.

## 6. Full regression results
- `npm run build --workspace=apps/server` (tsc): exit 0
- `npm run build --workspace=apps/web` (tsc -b && vite build): exit 0
- `npm run build` (root): exit 0
- `npx vitest run`: 31 files, 400 passed, exit 0

## 7. Remaining risks
- Dedicated unit tests for PENDING→RUNNING, PAUSED→RUNNING startedAt preservation, concurrent transitions, invalid terminal states, worker dispatch, and HTTP role tests were added in 10B.3I (see section 9).
- markExecutionRunning attemptCount increments on both paths (consistent with prior behavior).
- allowRepeatExecution mounted but frontend usage unverified (none found in apps/web/src).

## 8. No-change confirmation
- No Prisma schema/migration changes; no protected DB access/modify; no secrets inspected/printed; no AWS/Docker/OpenWA/nginx/production touched; no commits/pushes/merges/deployments; no dependency installs. All work in recovery-final only.

## 9. 10B.3I follow-up — PENDING dispatch and guarded-route non-mutation
- `apps/server/src/services/executionQueueWorker.ts` — recipient query now selects due parents with `status in ['RUNNING','PENDING']`; `ensureExecutionRunning` is called before claim/send and promotes PENDING→RUNNING through the shared atomic transition; the batch is skipped if promotion is refused.
- `apps/server/src/services/__tests__/pendingExecutionLifecycle.integration.test.ts` — 7/7 pass: scheduler → `createExecutionSnapshot` → worker → RUNNING/SENT/COMPLETED on a temp SQLite DB.
- `apps/server/src/controllers/__tests__/campaignExecution.guardedRoutes.nonMutation.http.test.ts` — 23/23 pass: 14 denied 401/403 cases plus positive controls, with business-table immutability and exactly-one/authorized `AUTHORIZATION_DENIED` or success audit assertions.
- `apps/server/src/controllers/__tests__/campaignExecution.http.test.ts` — extended allow-repeat functional side effects (ADMIN confirm → 200, correct `allowRepeat`, exactly one `REPEAT_AUTHORIZED`; missing/false confirm → 400 no change; PRO/EDITOR/unauth → 403/401); 37/37 pass.
- `apps/server/src/services/executionQueueWorker.test.ts`, `markExecutionRunning.test.ts`, `tests/workerDispatch.test.ts` — 11/11 pass after the worker change.
- Full unified suite excluding `phase7a-e2e.http.test.ts` (its hardcoded protected-DB hash guard does not match the current, unverified protected DB; it is excluded pending owner verification/restore): 34 files, 439 tests passed, exit 0. Server and web `tsc --noEmit`: exit 0.
- Test isolation: `campaignExecution.http.test.ts` and `phase7b-restore-guard.test.ts` now mock `../../config/db` with explicit temp clients and assert the datasource/protected hashes. Full-suite hash guard: `japa.db` stable before/after; `japa-before-phase1-20261210-221225.db` still matches its expected hash. `phase7a-e2e.http.test.ts` remains excluded pending owner verification/restore of `japa.db` (current hash differs from its hardcoded expected hash).