# PHASE 10B.3 — P1 Remediation

## 1. Root cause of each defect

### Issue 1 — Execution lifecycle transition
`markExecutionRunning()` (campaignExecution.util.ts) only issued `updateMany where status='PAUSED'`. `ensureExecutionRunning()` (executionQueueWorker.ts) called it for PENDING executions, so the update matched 0 rows and threw "Cannot transition from PENDING to RUNNING"; the worker caught it and returned false, leaving PENDING executions never dispatched (worker only selects RUNNING parents).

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
- Dedicated unit tests for PENDING→RUNNING, PAUSED→RUNNING startedAt preservation, concurrent transitions, invalid terminal states, worker dispatch, and HTTP role tests not yet added.
- markExecutionRunning attemptCount increments on both paths (consistent with prior behavior).
- allowRepeatExecution mounted but frontend usage unverified (none found in apps/web/src).

## 8. No-change confirmation
- No Prisma schema/migration changes; no protected DB access/modify; no secrets inspected/printed; no AWS/Docker/OpenWA/nginx/production touched; no commits/pushes/merges/deployments; no dependency installs. All work in recovery-final only.