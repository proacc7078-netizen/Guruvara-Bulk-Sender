# PHASE 10B.3C — Test Harness Investigation

## 1. Files inspected
- `apps/server/src/utils/campaignExecution.util.ts` (markExecutionRunning signature + implementation)
- `apps/server/src/services/executionQueueWorker.ts` (ensureExecutionRunning, worker tick)
- `apps/server/src/controllers/__tests__/campaignExecution.http.test.ts` (HTTP harness)
- `apps/server/src/routes/campaigns.routes.ts` (new guards + mounted allow-repeat)
- `apps/server/src/config/db.ts` (Prisma singleton)
- Existing crashRecovery/rerunFailed/mockCampaignWorker tests

## 2. Relevant function signatures
- `markExecutionRunning(prisma: PrismaClient, executionId: string): Promise<CampaignExecution>` — supports PAUSED→RUNNING and PENDING→RUNNING; throws "Cannot transition from {status} to RUNNING" otherwise.
- `ensureExecutionRunning(executionId, knownStatus?)` (private, ExecutionQueueWorker) — calls markExecutionRunning for PENDING.

## 3. Existing reusable helpers
- HTTP harness: temp SQLite DB via `process.env.DATABASE_URL` + `execFileSync prisma db push`; `vi.mock('../../middleware/auth.middleware', ...)` reading `x-test-user-role`/`x-test-auth` headers; Express server on random port; `prisma` singleton from config/db.
- Disposable DB pattern used by crashRecovery/rerunFailed tests: `TEST_DB_URL = file:...`, `execSync('npx prisma db push ...')` in beforeEach.
- Mock WhatsApp adapter factories in `mockWhatsAppAdapter.ts`.

## 4. Proposed test locations
- Lifecycle: new file `apps/server/src/utils/__tests__/markExecutionRunning.test.ts` (or add to existing util test) using disposable DB + direct Prisma calls.
- Worker integration: extend `mockCampaignWorker.test.ts` or new `executionWorker.dispatch.test.ts`.
- HTTP auth: add describe blocks to existing `campaignExecution.http.test.ts` (reuse harness) for the 5 newly guarded routes.

## 5. Exact test cases to add
- Lifecycle: PENDING→RUNNING sets startedAt; PAUSED→RUNNING preserves startedAt; RUNNING rejected; STOPPED/COMPLETED rejected; concurrent calls; attemptCount increments.
- HTTP: for each of 5 routes, ADMIN allow (2xx), PRO allow/deny per policy, EDITOR deny (403), unauthenticated (401); verify no DB mutation on deny.

## 6. Genuine technical blockers
- None fundamental. The harness exists and is reusable. The blocker in prior phases was time/effort, not infrastructure. Worker dispatch integration requires campaign+schedule+recipient+message fixtures (complex but feasible, as crashRecovery tests already do similar).

## 7. Recommended minimal implementation plan
1. Add lifecycle test file using disposable DB, direct prisma execution creation.
2. Add HTTP describe blocks to existing http test file reusing harness.
3. Run targeted + full suite.

## Restrictions honored
Read-only; no edits, no DB access, no secrets, no infra.