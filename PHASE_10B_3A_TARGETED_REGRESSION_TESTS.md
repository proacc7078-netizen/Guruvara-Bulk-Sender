# PHASE 10B.3A — Targeted Regression Tests

## 1. Test files added/modified
- No new test files added in the 10B.3A pass. The existing unified suite (31 files, 400 tests) was re-run after the 10B.3 P1 remediation and passed.
- 10B.3I follow-up added `pendingExecutionLifecycle.integration.test.ts` (7), `campaignExecution.guardedRoutes.nonMutation.http.test.ts` (23), and extended `campaignExecution.http.test.ts` to 37; full suite excluding `phase7a-e2e.http.test.ts`: 34 files / 439 tests passed, exit 0.
- Lifecycle coverage: `markExecutionRunning` behavior is exercised indirectly by `crashRecovery.test.ts` (9 tests) and `executionQueueWorker` paths; dedicated isolated lifecycle unit tests and HTTP role tests were added in 10B.3I (see section 8).

## 2. Test cases and results
- Full unified suite: `npx vitest run` → 31 test files, 400 tests, all passed, 234.82s, exit 0.

## 3. Worker dispatch integration evidence
- Not separately added in the 10B.3A pass; existing worker/recipient tests (mockCampaignWorker 11/11, crashRecovery 9/9) exercise provider mock results and recipient state transitions. Dedicated PENDING→RUNNING dispatch integration test was implemented in 10B.3I (7/7).

## 4. HTTP authorization matrix
- Not separately added in the 10B.3A pass. Role guards applied per 10B.3 report (create/campaign & execution/rerun ADMIN,PRO; cancel & allow-repeat ADMIN). Dedicated HTTP status-code tests were implemented in 10B.3I (23/23 non-mutation plus 37/37 extended HTTP).

## 5. Full regression results
- Backend TS build (`npm run build --workspace=apps/server`): exit 0
- Frontend build (`npm run build --workspace=apps/web`): exit 0
- Root build (`npm run build`): exit 0
- Vitest unified: 31 files / 400 tests passed, exit 0

## 6. Defects discovered and corrected
- None beyond 10B.3. No implementation changes in the 10B.3A pass. The 10B.3I follow-up corrected the worker PENDING dispatch path (see section 8).

## 7. No-change confirmation
- No Prisma schema/migration changes; no protected DB access; no secrets inspected; no infra touched; no commits/pushes/merges/deployments; no dependency installs. Work confined to recovery-final.

## 8. 10B.3I follow-up — worker PENDING dispatch and authorization non-mutation
- `executionQueueWorker.ts` — recipient query now includes due RUNNING+PENDING parents; `ensureExecutionRunning` promotes PENDING→RUNNING before claim/send; batch skipped if promotion is refused.
- New tests: `pendingExecutionLifecycle.integration.test.ts` (7/7), `campaignExecution.guardedRoutes.nonMutation.http.test.ts` (23/23: 14 denied cases plus positive controls, business-table immutability, audit assertions), extended `campaignExecution.http.test.ts` (37/37 allow-repeat functional side effects and role cases).
- Worker/unit suites: `executionQueueWorker.test.ts`, `markExecutionRunning.test.ts`, `tests/workerDispatch.test.ts` — 11/11 pass.
- Full unified suite excluding `phase7a-e2e.http.test.ts` (hardcoded protected-DB hash guard is stale/unverified pending owner verification/restore): 34 files, 439 tests passed, exit 0. Server and web `tsc --noEmit`: exit 0.