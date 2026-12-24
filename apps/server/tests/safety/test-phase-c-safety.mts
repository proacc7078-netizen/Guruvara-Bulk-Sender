/**
 * Phase C — worker orchestration + controller safety tests (test-only).
 *
 * Uses the minimal DI seam: ExecutionDeliveryService(adapterOverride) and
 * ExecutionQueueWorker(pollMs, deliveryService). Production defaults unchanged.
 * Real service logic + disposable SQLite; provider is a mock only.
 *
 * Run from recovery repo:
 *   node --import tsx --test test-phase-c-safety.mts
 */

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const FW = 'C:\\Users\\DELL\\Desktop\\Bulk send guruvara\\japa-message-cms-recovery-final';
const WS = FW;
const DB_NAME = `phasec-${process.pid}.db`;
const DB_PATH = path.join(WS, 'prisma', DB_NAME);

process.env.DATABASE_URL = `file:${DB_PATH.replace(/\\/g, '/')}`;
process.env.SQLITE_JOURNAL_MODE = 'delete';
// Fail-closed test isolation: unless a test explicitly opts into a real
// provider config, the provider registry resolves to the safe unconfigured
// adapter, so no execution/send path can reach a real WhatsApp provider by
// accident. Tests that need a provider inject a mock adapter instead.
process.env.WHATSAPP_PROVIDER = 'none';

execFileSync(
  process.execPath,
  [
    path.join(WS, 'node_modules', 'prisma', 'build', 'index.js'),
    'db',
    'push',
    '--skip-generate',
    '--accept-data-loss',
    `--schema=${path.join(WS, 'prisma', 'schema.prisma')}`,
  ],
  {
    cwd: WS,
    shell: false,
    env: { ...process.env },
    stdio: 'inherit',
  }
);

const { prisma } = await import(pathToFileURL(path.join(FW, 'apps/server/src/config/db.ts')).href);
const { whatsappProviderRegistry } = await import(
  pathToFileURL(path.join(FW, 'apps/server/src/services/whatsapp/index.ts')).href
);
const originalGetAdapter = whatsappProviderRegistry.getAdapter;
const { ExecutionDeliveryService } = await import(
  pathToFileURL(path.join(FW, 'apps/server/src/services/executionDelivery.service.ts')).href
);
const { ExecutionQueueWorker } = await import(
  pathToFileURL(path.join(FW, 'apps/server/src/services/executionQueueWorker.ts')).href
);
const gs = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/globalStop.service.ts')).href);
const cool = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/cooldown.service.ts')).href);
const safety = await import(pathToFileURL(path.join(FW, 'apps/server/src/controllers/safety.controller.ts')).href);
const campSafety = await import(
  pathToFileURL(path.join(FW, 'apps/server/src/controllers/campaignSafety.controller.ts')).href
);
const execCtrl = await import(
  pathToFileURL(path.join(FW, 'apps/server/src/controllers/campaignExecution.controller.ts')).href
);
const auth = await import(pathToFileURL(path.join(FW, 'apps/server/src/middleware/auth.middleware.ts')).href);
const waCtrl = await import(
  pathToFileURL(path.join(FW, 'apps/server/src/controllers/whatsapp.controller.ts')).href
);

/* ----------------------------- helpers ----------------------------- */

let seq = 0;
let userSeq = 0;
async function mkRecipient(consent: string | null): Promise<string> {
  seq++;
  const r = await prisma.recipient.create({
    data: {
      name: `R${seq}`,
      whatsappNumber: `1555${String(seq).padStart(7, '0')}`,
      normalizedPhone: `norm-${seq}`,
      source: 'phasec',
      consentStatus: consent,
    },
  });
  return r.id;
}
async function mkCampaign(): Promise<string> {
  return (await prisma.campaign.create({ data: { name: `C${seq}-${Date.now()}`, status: 'READY' } })).id;
}
async function mkExecution(
  campaignId: string,
  opts: { status?: string; allowRepeat?: boolean; scheduledAt?: Date } = {}
): Promise<string> {
  return (
    await prisma.campaignExecution.create({
      data: {
        campaignId,
        status: opts.status ?? 'PENDING',
        scheduledAt: opts.scheduledAt ?? new Date(Date.now() - 1000),
        messageBody: 'body',
        allowRepeat: opts.allowRepeat ?? false,
      },
    })
  ).id;
}
async function mkExecRecipient(
  executionId: string,
  recipientId: string,
  opts: { status?: string; providerMessageId?: string | null } = {}
): Promise<void> {
  await prisma.campaignExecutionRecipient.create({
    data: {
      executionId,
      recipientId,
      whatsappNumber: '15550000000',
      status: opts.status ?? 'PENDING',
      providerMessageId: opts.providerMessageId ?? null,
    },
  });
}
function fakeAdapter(handler: (kind: 'text' | 'media', recipient: string) => any) {
  return {
    sendText: async (r: string) => handler('text', r),
    sendMedia: async (r: string) => handler('media', r),
    verifyConnection: async () => ({ verified: true, reason: 'VERIFIED', message: 'Fake adapter verified' }),
  } as any;
}
function mkRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => {
    r.statusCode = c;
    return r;
  };
  r.json = (o: any) => {
    r.body = o;
    return r;
  };
  return r;
}
function mkReq(o: { session?: any; params?: any; body?: any; method?: string; url?: string }) {
  return {
    session: o.session,
    params: o.params ?? {},
    body: o.body ?? {},
    method: o.method ?? 'POST',
    originalUrl: o.url ?? '/x',
    ip: '127.0.0.1',
  } as any;
}
async function seedUsers() {
  userSeq++;
  const adminEmail = `admin-${userSeq}@t`;
  const proEmail = `pro-${userSeq}@t`;
  await prisma.user.create({ data: { email: adminEmail, password: 'x', role: 'ADMIN' } });
  await prisma.user.create({ data: { email: proEmail, password: 'x', role: 'PRO' } });
  const admin = await prisma.user.findUnique({ where: { email: adminEmail }, select: { id: true } });
  const pro = await prisma.user.findUnique({ where: { email: proEmail }, select: { id: true } });
  return { admin: admin!.id, pro: pro!.id };
}
async function ensureProviderRow() {
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    update: { providerAuthFailed: false, cooldownExpiresAt: null, cooldownReason: null },
    create: { id: 'singleton', provider: 'openwa', breakerState: 'closed', breakerConsecutiveFailures: 0 },
  });
}

beforeEach(async () => {
  await prisma.inFlightRequest.deleteMany({});
  await gs.clearGlobalStop();
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.recipientSuppression.deleteMany({});
  await prisma.campaignExecutionRecipient.deleteMany({});
  await prisma.campaignExecution.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.recipient.deleteMany({});
  await ensureProviderRow();
  await cool.resetProviderState();
});

after(async () => {
  whatsappProviderRegistry.getAdapter = originalGetAdapter;
  await prisma.$disconnect().catch(() => {});
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const p = DB_PATH + suffix;
    if (existsSync(p)) rmSync(p, { force: true });
  }
});

/* ------------------------------------------------------------------
   WhatsApp provider-call isolation for the send-test controller tests.
   Every WhatsApp adapter sends its request through globalThis.fetch.
   Stubbing it here guarantees no test can reach a real provider and lets
   us count provider invocations. The real sendTest handler is exercised
   (its safety gates run unchanged); only the transport is mocked.
   ------------------------------------------------------------------ */
let fetchCallCount = 0;
const realFetch = globalThis.fetch as any;
function stubProviderFetch(handler: (url: string, init: any) => Promise<any>): void {
  fetchCallCount = 0;
  globalThis.fetch = ((url: string, init: any) => {
    fetchCallCount++;
    return handler(url, init);
  }) as any;
}
function restoreProviderFetch(): void {
  globalThis.fetch = realFetch;
}
const OFFICIAL_ENV_VARS = {
  WHATSAPP_PROVIDER: 'official',
  WHATSAPP_ACCESS_TOKEN: 'test-token',
  WHATSAPP_BUSINESS_ACCOUNT_ID: 'test-ba',
  WHATSAPP_PHONE_NUMBER_ID: 'test-pn',
} as const;
const savedEnv: Record<string, string | undefined> = {};
function useOfficialProvider(): void {
  for (const key of Object.keys(OFFICIAL_ENV_VARS)) {
    savedEnv[key] = process.env[key];
    process.env[key] = OFFICIAL_ENV_VARS[key];
  }
}
function restoreProviderEnv(): void {
  for (const key of Object.keys(OFFICIAL_ENV_VARS)) {
    const prev = savedEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

/* ============================ Worker ============================ */

test('A 401 terminal: stop after first recipient, no further provider calls', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  const r2 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  await mkExecRecipient(e, r2);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', metaError: { httpStatus: 401 } };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  const res = await worker.processCycle();
  assert.equal(calls, 1);
  assert.ok(res.failed >= 1);
  const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: e } });
  // Attempted recipient (r1) should be FAILED; unattempted (r2) should remain PENDING
  const r1Row = rows.find((x) => x.recipientId === r1)!;
  const r2Row = rows.find((x) => x.recipientId === r2)!;
  assert.equal(r1Row.status, 'FAILED');
  assert.equal(r2Row.status, 'PENDING');
  // Execution should not be FAILED while PENDING recipients remain
  const exec = await prisma.campaignExecution.findUnique({ where: { id: e } });
  assert.ok(exec!.status === 'RUNNING' || exec!.status === 'PENDING');
});

test('B 403 terminal: same as 401', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  const r2 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  await mkExecRecipient(e, r2);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', metaError: { httpStatus: 403 } };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 1);
  const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: e } });
  const r1Row = rows.find((x) => x.recipientId === r1)!;
  const r2Row = rows.find((x) => x.recipientId === r2)!;
  assert.equal(r1Row.status, 'FAILED');
  assert.equal(r2Row.status, 'PENDING');
});

test('C 429 cooldown: one provider call, cooldown persisted, no retry loop', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  const r2 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  await mkExecRecipient(e, r2);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', metaError: { httpStatus: 429, retryAfterSeconds: 120 } };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 1);
  const cd = await cool.getCooldownState();
  assert.equal(cd!.reason, '429');
});

test('D 409 session-not-ready: one provider call, 409 cooldown, no loop', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', metaError: { httpStatus: 409 } };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 1);
  assert.equal((await cool.getCooldownState())!.reason, '409');
});

test('E ambiguous outcome: not auto-resent, recipient AMBIGUOUS', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: false, errorCode: 'WHATSAPP_SEND_FAILED', metaError: { httpStatus: 500 } };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 1);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.status, 'AMBIGUOUS');
  assert.equal(row!.nextAttemptAt, null);
});

test('F1 gate-blocked (STOP) causes no provider call and no attempt increment', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm' };
  });
  await gs.requestGlobalStop('stop');
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 0);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.attemptCount, 0);
});

test('F2 consent-blocked recipient: no provider call, no attempt increment', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient(null);
  await mkExecRecipient(e, r1);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 0);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.attemptCount, 0);
});

test('F3 success: attempt count equals provider invocations (1)', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm1' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(calls, 1);
  assert.equal(row!.attemptCount, calls);
});

test('G1 suppressed recipient: gate blocks, no provider call', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  await prisma.recipientSuppression.create({ data: { recipientId: r1, reason: 'opt-out' } });
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 0);
});

test('G2 duplicate (providerMessageId present): gate blocks, no provider call', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { providerMessageId: 'already' });
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 0);
});

test('F4 AMBIGUOUS recipient: delivery blocked, zero provider calls, no attempt', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const svc = new ExecutionDeliveryService(prisma);
  let gateThrew = false;
  try {
    await svc.sendExecutionRecipient(`${e}:${r1}`);
  } catch {
    // The delivery gate blocks AMBIGUOUS recipients by throwing a safety
    // exception before any provider call. That thrown exception is the block.
    gateThrew = true;
  }
  assert.equal(gateThrew, true, 'sendExecutionRecipient must throw (gate-blocked) for AMBIGUOUS recipients');
  assert.equal(calls, 0);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.attemptCount, 0);
  assert.equal(row!.status, 'AMBIGUOUS');
});

test('F5 manual send on AMBIGUOUS is rejected with zero provider effect', async () => {
  await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await execCtrl.sendExecutionRecipient(
    mkReq({ session: { userId: 'u' }, params: { id: c, executionRecipientId: `${e}:${r1}` } }),
    res
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.code, 'AMBIGUOUS_RECIPIENT');
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.attemptCount, 0);
});

test('F6 resolution to DELIVERED prevents another send', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const rr = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'DELIVERED', note: 'verified' } }),
    rr
  );
  assert.equal(rr.statusCode, 200);
  const res = mkRes();
  await execCtrl.sendExecutionRecipient(
    mkReq({ session: { userId: 'u' }, params: { id: c, executionRecipientId: `${e}:${r1}` } }),
    res
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.code, 'ALREADY_SENT');
});

test('F7 resolution to FAILED introduces no automatic retry', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const rr = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'FAILED', note: 'undelivered' } }),
    rr
  );
  assert.equal(rr.statusCode, 200);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  await worker.processCycle();
  assert.equal(calls, 0);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.status, 'FAILED');
  assert.equal(row!.attemptCount, 0);
});

test('H success control: SENT recorded, exactly one call', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  let calls = 0;
  const adapter = fakeAdapter(() => {
    calls++;
    return { success: true, providerMessageId: 'm1' };
  });
  whatsappProviderRegistry.getAdapter = () => adapter;
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 5000 });
  const res = await worker.processCycle();
  assert.equal(calls, 1);
  assert.equal(res.sent, 1);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.status, 'SENT');
  assert.equal(row!.providerMessageId, 'm1');
});

/* ============================ Controllers ============================ */

test('CA1 clear STOP succeeds with no in-flight', async () => {
  const { admin } = await seedUsers();
  await gs.requestGlobalStop('x');
  const res = mkRes();
  await safety.clearGlobalStopState(mkReq({ session: { userId: admin }, body: { confirm: true } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal((await gs.getGlobalStop()).active, false);
});

test('CA2 clear STOP rejected while in-flight; state unchanged', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1);
  await gs.beginInFlight({ executionId: e, recipientId: r1, campaignId: c, workerId: 'w', allowRepeat: false });
  await gs.requestGlobalStop('x');
  const res = mkRes();
  await safety.clearGlobalStopState(mkReq({ session: { userId: admin }, body: { confirm: true } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.code, 'IN_FLIGHT');
  assert.equal((await gs.getGlobalStop()).active, true);
});

test('CA3 clear STOP authorization failure blocks clear', async () => {
  const { pro } = await seedUsers();
  await gs.requestGlobalStop('x');
  const res = mkRes();
  await safety.clearGlobalStopState(mkReq({ session: { userId: pro } }), res);
  assert.equal(res.statusCode, 403);
  assert.equal((await gs.getGlobalStop()).active, true);
  const res2 = mkRes();
  await safety.clearGlobalStopState(mkReq({ session: {} }), res2);
  assert.equal(res2.statusCode, 401);
});

test('CB1 resolve AMBIGUOUS to DELIVERED with note', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'DELIVERED', note: 'verified' } }),
    res
  );
  assert.equal(res.statusCode, 200);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.status, 'DELIVERED');
});

test('CB2 invalid decision rejected', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'MAYBE' } }),
    res
  );
  assert.equal(res.statusCode, 400);
});

test('CB3 already-resolved cannot be resolved again', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'DELIVERED' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'DELIVERED', note: 'x' } }),
    res
  );
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.code, 'NOT_AMBIGUOUS');
});

test('CB4 unauthorized resolve rejected', async () => {
  const { pro } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: pro }, params: { executionId: e, recipientId: r1 }, body: { decision: 'DELIVERED', note: 'x' } }),
    res
  );
  assert.equal(res.statusCode, 403);
});

test('CB5 operator note is required (SPEC) — exposes defect if not enforced', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'FAILED' } }),
    res
  );
  // Spec: a required operator note must be enforced. If the controller accepts
  // a missing note, this assertion fails and the defect is preserved.
  assert.equal(res.statusCode, 400, 'missing operator note must be rejected');
});

test('CB6 empty operator note is rejected', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'FAILED', note: '' } }),
    res
  );
  assert.equal(res.statusCode, 400);
  const row = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r1 } },
  });
  assert.equal(row!.status, 'AMBIGUOUS');
});

test('CB7 whitespace-only operator note is rejected', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = await mkRecipient('GRANTED');
  await mkExecRecipient(e, r1, { status: 'AMBIGUOUS' });
  const res = mkRes();
  await safety.resolveAmbiguous(
    mkReq({ session: { userId: admin }, params: { executionId: e, recipientId: r1 }, body: { decision: 'FAILED', note: '   ' } }),
    res
  );
  assert.equal(res.statusCode, 400);
});

test('CC1 suppression add: unauthorized rejected', async () => {
  const { pro } = await seedUsers();
  const r1 = await mkRecipient('GRANTED');
  const res = mkRes();
  await safety.addSuppression(mkReq({ session: { userId: pro }, body: { recipientId: r1, reason: 'x' } }), res);
  assert.equal(res.statusCode, 403);
});

test('CC2 valid suppression recorded; duplicate safe', async () => {
  const { admin } = await seedUsers();
  const r1 = await mkRecipient('GRANTED');
  const res = mkRes();
  await safety.addSuppression(mkReq({ session: { userId: admin }, body: { recipientId: r1, reason: 'opt-out' } }), res);
  assert.equal(res.statusCode, 201);
  const res2 = mkRes();
  await safety.addSuppression(mkReq({ session: { userId: admin }, body: { recipientId: r1, reason: 'again' } }), res2);
  assert.equal(res2.statusCode, 409);
});

function sendTestReq() {
  return mkReq({ session: { userId: 'admin' }, body: { to: '15551234567', message: 'hi' } });
}

test('ST1 global STOP blocks test-send with zero adapter calls', async () => {
  useOfficialProvider();
  stubProviderFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  try {
    await gs.requestGlobalStop('stop');
    const res = mkRes();
    await waCtrl.sendTest(sendTestReq(), res, (() => {}) as any);
    assert.equal(res.statusCode, 503);
    assert.equal(fetchCallCount, 0);
  } finally {
    restoreProviderFetch();
    restoreProviderEnv();
  }
});

test('ST2 active cooldown blocks test-send with zero adapter calls', async () => {
  useOfficialProvider();
  stubProviderFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  try {
    await cool.setProviderCooldown('429', 429, 120);
    const res = mkRes();
    await waCtrl.sendTest(sendTestReq(), res, (() => {}) as any);
    assert.equal(res.statusCode, 503);
    assert.equal(fetchCallCount, 0);
  } finally {
    restoreProviderFetch();
    restoreProviderEnv();
  }
});

test('ST3 active circuit breaker blocks test-send with zero adapter calls', async () => {
  useOfficialProvider();
  stubProviderFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  try {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(), breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });
    const res = mkRes();
    await waCtrl.sendTest(sendTestReq(), res, (() => {}) as any);
    assert.equal(res.statusCode, 503);
    assert.equal(fetchCallCount, 0);
  } finally {
    restoreProviderFetch();
    restoreProviderEnv();
  }
});

test('ST4 provider read failure fails closed with no adapter call', async () => {
  // Provider selected but credentials incomplete: config resolution fails and
  // the send is refused before any adapter call.
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of [
    'WHATSAPP_PROVIDER',
    'WHATSAPP_ACCESS_TOKEN',
    'WHATSAPP_BUSINESS_ACCOUNT_ID',
    'WHATSAPP_PHONE_NUMBER_ID',
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.WHATSAPP_PROVIDER = 'official';
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  stubProviderFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  try {
    const res = mkRes();
    await waCtrl.sendTest(sendTestReq(), res, (() => {}) as any);
    assert.equal(res.statusCode, 409);
    assert.equal(fetchCallCount, 0);
  } finally {
    restoreProviderFetch();
    for (const key of Object.keys(savedEnv)) {
      const prev = savedEnv[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
});

test('ST5 eligible provider proceeds to the mocked adapter', async () => {
  useOfficialProvider();
  stubProviderFetch(async () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'm1' }] }) }));
  try {
    const res = mkRes();
    await waCtrl.sendTest(sendTestReq(), res, (() => {}) as any);
    assert.equal(res.statusCode, 200);
    assert.equal(fetchCallCount, 1);
  } finally {
    restoreProviderFetch();
    restoreProviderEnv();
  }
});

test('CD1 pause then resume works; terminal STOP cannot resume', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  // RUNNING -> PAUSED is legal
  const pr = mkRes();
  await campSafety.pauseExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), pr);
  assert.equal(pr.statusCode, 200);
  // PAUSED -> RUNNING is legal
  const rr = mkRes();
  await campSafety.resumeExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), rr);
  assert.equal(rr.statusCode, 200);
  // STOPPED is terminal and is only reachable from PAUSED: pause again, then stop
  const pr2 = mkRes();
  await campSafety.pauseExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), pr2);
  assert.equal(pr2.statusCode, 200);
  const sr = mkRes();
  await campSafety.stopExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e }, body: { confirm: true } }), sr);
  assert.equal(sr.statusCode, 200);
  // Resume from STOPPED is rejected (STOPPED !== PAUSED)
  const rr2 = mkRes();
  await campSafety.resumeExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), rr2);
  assert.equal(rr2.statusCode, 409);
  assert.equal(rr2.body.error.code, 'NOT_PAUSED');
});

test('CD2 resume blocked under global STOP', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'PAUSED' });
  await gs.requestGlobalStop('x');
  const res = mkRes();
  await campSafety.resumeExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.code, 'GLOBAL_STOP_ACTIVE');
});

test('CD3 stop requires confirmation', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const res = mkRes();
  await campSafety.stopExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error.code, 'CONFIRMATION_REQUIRED');
});

test('CD4 mismatched campaign/execution id rejected', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  const res = mkRes();
  await campSafety.pauseExecution(mkReq({ session: { userId: admin }, params: { id: 'other', executionId: e } }), res);
  assert.equal(res.statusCode, 404);
});

test('CE1 requireRole(ADMIN): unauthenticated is rejected before controller', async () => {
  const { admin } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  let nextCalled = false;
  const res = mkRes();
  await auth.requireRole('ADMIN' as any)(
    mkReq({ session: {}, params: { id: c, executionId: e } }),
    res,
    (() => {
      nextCalled = true;
    }) as any
  );
  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
  assert.equal((await prisma.campaignExecution.findUnique({ where: { id: e } }))!.status, 'RUNNING');
});

test('CE2 requireRole(ADMIN): non-admin PRO is rejected before controller', async () => {
  const { pro } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  let nextCalled = false;
  const res = mkRes();
  await auth.requireRole('ADMIN' as any)(
    mkReq({ session: { userId: pro }, params: { id: c, executionId: e } }),
    res,
    (() => {
      nextCalled = true;
    }) as any
  );
  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
  assert.equal((await prisma.campaignExecution.findUnique({ where: { id: e } }))!.status, 'RUNNING');
});

test('CE3 requireRole(ADMIN): admin proceeds to controller', async () => {
  const { admin } = await seedUsers();
  let nextCalled = false;
  const res = mkRes();
  await auth.requireRole('ADMIN' as any)(
    mkReq({ session: { userId: admin } }),
    res,
    (() => {
      nextCalled = true;
    }) as any
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('CD5 allow-repeat requires admin + confirm', async () => {
  const { admin, pro } = await seedUsers();
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const r1 = mkRes();
  await campSafety.allowRepeatExecution(mkReq({ session: { userId: pro }, params: { id: c, executionId: e }, body: { confirm: true } }), r1);
  assert.equal(r1.statusCode, 403);
  const r2 = mkRes();
  await campSafety.allowRepeatExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e } }), r2);
  assert.equal(r2.statusCode, 400);
  const r3 = mkRes();
  await campSafety.allowRepeatExecution(mkReq({ session: { userId: admin }, params: { id: c, executionId: e }, body: { confirm: true } }), r3);
  assert.equal(r3.statusCode, 200);
  assert.equal((await prisma.campaignExecution.findUnique({ where: { id: e } }))!.allowRepeat, true);
});