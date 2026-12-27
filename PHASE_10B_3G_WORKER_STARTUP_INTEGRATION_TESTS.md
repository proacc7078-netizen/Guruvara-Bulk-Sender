# PHASE 10B.3G — Worker Startup-Dispatch Integration Tests

## 1. Test file
- Created: `tests/workerDispatch.test.ts` (1 test, passes).

## 2. Worker discovery/dispatch path tested
- Real `ExecutionQueueWorker.processCycle()` against disposable SQLite DB with campaign/message/recipient/execution fixtures and mock WhatsApp adapter. The original harness seeded RUNNING (the pre-fix worker only processed RUNNING parents). After 10B.3I, the worker also selects due PENDING parents and promotes them via `ensureExecutionRunning`; a dedicated integration test (`pendingExecutionLifecycle.integration.test.ts`, 7/7) covers the scheduler → `createExecutionSnapshot` → worker path. The original test dispatched the PENDING recipient, the provider mock returned success, the recipient became SENT, and the execution finalized to COMPLETED.

## 3. Test results
- Worker dispatch test: 1 file, 1 test, passed, 2.51s, exit 0.
- Full unified suite (3D/3G pass): 33 files, 413 tests, all passed, 139.81s, exit 0.
- 10B.3I follow-up full suite (excluding `phase7a-e2e.http.test.ts`, whose hardcoded protected-DB hash guard is stale/unverified): 34 files, 439 tests passed, exit 0. Server and web `tsc --noEmit`: exit 0.

## 4. Key finding
- Correction (10B.3I): the original statement was inaccurate. The worker does not only process RUNNING parents; it selects due PENDING parents and calls `ensureExecutionRunning`, which performs the PENDING→RUNNING transition via the shared atomic `markExecutionRunning` before claim/send. A batch is skipped if promotion is refused. The original "by design, not a defect" wording is superseded by the reproduced defect and the production fix.

## 5. No-change confirmation
- 10B.3G pass itself: no production code changes; no schema/migration; no protected DB; no secrets; no infra; no commits. Only the test file was added.
- 10B.3I follow-up: production fix in `executionQueueWorker.ts`, plus the new/extended tests listed in 3P1 section 9.