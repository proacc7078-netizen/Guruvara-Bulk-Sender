/**
 * Tier B — database-backed safety tests (test-only).
 *
 * Runs the REAL service logic (globalStop, deliveryGate, cooldown, execution
 * util) against a DISPOSABLE SQLite database created inside the isolated
 * verify-ws workspace. No production DB, no network, no provider, no app boot.
 *
 * Run from verify-ws:
 *   node --import tsx --test test-tier-b-safety.mts
 */

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const FW = 'C:\\Users\\DELL\\Desktop\\Bulk send guruvara\\japa-message-cms-recovery-final';
const DB_NAME = `tierb-${process.pid}.db`;
const DB_PATH = path.join(FW, 'prisma', DB_NAME);

// Isolation: point Prisma at a disposable file inside the main project's prisma folder.
process.env.DATABASE_URL = `file:${DB_PATH.replace(/\\/g, '/')}`;
process.env.SQLITE_JOURNAL_MODE = 'delete';

// Apply the schema to the disposable DB using the already-installed Prisma CLI from the main project.
execFileSync(
  `"${path.join(FW, 'node_modules', '.bin', 'prisma.cmd')}"`,
  ['db', 'push', '--skip-generate', '--accept-data-loss', '--schema=prisma/schema.prisma'],
  { cwd: FW, shell: true, env: { ...process.env }, stdio: 'inherit', windowsHide: true }
);

const { prisma } = await import(pathToFileURL(path.join(FW, 'apps/server/src/config/db.ts')).href);
const gs = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/globalStop.service.ts')).href);
const gate = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/deliveryGate.service.ts')).href);
const cool = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/cooldown.service.ts')).href);
const util = await import(pathToFileURL(path.join(FW, 'apps/server/src/utils/campaignExecution.util.ts')).href);

let phoneSeq = 0;
async function mkRecipient(consent: string | null): Promise<string> {
  phoneSeq++;
  const r = await prisma.recipient.create({
    data: {
      name: `R${phoneSeq}`,
      whatsappNumber: `1555${String(phoneSeq).padStart(7, '0')}`,
      normalizedPhone: `norm-${phoneSeq}`,
      source: 'tierb',
      consentStatus: consent,
    },
  });
  return r.id;
}
async function mkCampaign(): Promise<string> {
  const c = await prisma.campaign.create({ data: { name: `C${phoneSeq}-${Date.now()}`, status: 'READY' } });
  return c.id;
}
async function mkExecution(
  campaignId: string,
  opts: { status?: string; allowRepeat?: boolean } = {}
): Promise<string> {
  const e = await prisma.campaignExecution.create({
    data: {
      campaignId,
      status: opts.status ?? 'PENDING',
      scheduledAt: new Date(),
      messageBody: 'body',
      allowRepeat: opts.allowRepeat ?? false,
    },
  });
  return e.id;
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

async function ensureProviderRow(): Promise<void> {
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    update: {},
    create: { id: 'singleton', provider: 'openwa', breakerState: 'closed', breakerConsecutiveFailures: 0, providerAuthFailed: false },
  });
}

beforeEach(async () => {
  await prisma.inFlightRequest.deleteMany({});
  await gs.clearGlobalStop();
  await prisma.recipientSendClaim.deleteMany({});
  await ensureProviderRow();
  await cool.resetProviderState();
});

after(async () => {
  await prisma.$disconnect().catch(() => {});
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const p = DB_PATH + suffix;
    if (existsSync(p)) rmSync(p, { force: true });
  }
});

/* ============================ A. Global STOP ============================ */

test('A1 STOP activation sets active + STOPPING/STOPPED', async () => {
  await gs.requestGlobalStop('test');
  const s = await gs.getGlobalStop();
  assert.equal(s.active, true);
  assert.ok(s.state === 'STOPPING' || s.state === 'STOPPED');
});

test('A2 STOP activation is idempotent (no regression)', async () => {
  await gs.requestGlobalStop('first');
  await gs.requestGlobalStop('second');
  const s = await gs.getGlobalStop();
  assert.equal(s.active, true);
});

test('A3 STOP state persists across reads', async () => {
  await gs.requestGlobalStop('persist');
  const a = await gs.getGlobalStop();
  const b = await gs.getGlobalStop();
  assert.equal(a.active, b.active);
  assert.equal(a.state, b.state);
});

test('A4 isSendingBlocked fails closed when state unreadable', async () => {
  const orig = prisma.globalStop.findUnique;
  (prisma.globalStop as any).findUnique = async () => {
    throw new Error('db down');
  };
  try {
    assert.equal(await gs.isSendingBlocked(), true);
  } finally {
    (prisma.globalStop as any).findUnique = orig;
  }
});

test('A5 STOP clear returns to INACTIVE', async () => {
  await gs.requestGlobalStop('x');
  await gs.clearGlobalStop();
  const s = await gs.getGlobalStop();
  assert.equal(s.active, false);
  assert.equal(s.state, 'INACTIVE');
});

test('A6 clearGlobalStop is service-authoritative while in-flight', async () => {
  // Service-level: clear is rejected while an in-flight request exists.
  await gs.clearGlobalStop();
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const claim = await gs.beginInFlight({
    executionId: e,
    recipientId: r,
    campaignId: c,
    workerId: 'w1',
    allowRepeat: false,
  });
  assert.equal(claim.ok, true);
  await gs.requestGlobalStop('stop-with-inflight');
  const during = await gs.getGlobalStop();
  assert.equal(during.state, 'STOPPING');
  await assert.rejects(() => gs.clearGlobalStop(), (err: any) => err.code === 'IN_FLIGHT');
  assert.equal((await gs.getGlobalStop()).active, true);
});

test('A7 STOPPING settles to STOPPED only when no in-flight', async () => {
  await gs.clearGlobalStop();
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const claim = await gs.beginInFlight({
    executionId: e,
    recipientId: r,
    campaignId: c,
    workerId: 'w1',
    allowRepeat: false,
  });
  assert.equal(claim.ok, true);
  await gs.requestGlobalStop('s');
  assert.equal((await gs.getGlobalStop()).state, 'STOPPING');
  await gs.settleInFlight((claim as any).id, 'COMPLETED');
  const settled = await gs.settleGlobalStopIfComplete();
  assert.equal(settled, 'STOPPED');
});

test('A8 clearGlobalStop is blocked by in-flight (service-authoritative)', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await gs.beginInFlight({ executionId: e, recipientId: r, campaignId: c, workerId: 'w', allowRepeat: false });
  await gs.requestGlobalStop('stop');
  await assert.rejects(() => gs.clearGlobalStop(), (err: any) => err.code === 'IN_FLIGHT');
  assert.equal((await gs.getGlobalStop()).active, true);
});

test('A9 clearGlobalStop succeeds with zero in-flight', async () => {
  await gs.requestGlobalStop('stop');
  assert.equal((await gs.getGlobalStop()).state, 'STOPPED');
  await gs.clearGlobalStop();
  assert.equal((await gs.getGlobalStop()).active, false);
});

test('A10 clearGlobalStop is idempotent when already cleared', async () => {
  await gs.clearGlobalStop();
  await gs.clearGlobalStop();
  const s = await gs.getGlobalStop();
  assert.equal(s.active, false);
  assert.equal(s.state, 'INACTIVE');
});

test('A11 requestGlobalStop is idempotent and never regresses STOPPED', async () => {
  // No in-flight: stays STOPPED across repeats.
  await gs.requestGlobalStop('a');
  assert.equal((await gs.getGlobalStop()).state, 'STOPPED');
  await gs.requestGlobalStop('b');
  assert.equal((await gs.getGlobalStop()).state, 'STOPPED');
  // With in-flight: STOPPING, and repeated activation stays STOPPING.
  await gs.clearGlobalStop();
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await gs.beginInFlight({ executionId: e, recipientId: r, campaignId: c, workerId: 'w', allowRepeat: false });
  await gs.requestGlobalStop('c');
  assert.equal((await gs.getGlobalStop()).state, 'STOPPING');
  await gs.requestGlobalStop('d');
  assert.equal((await gs.getGlobalStop()).state, 'STOPPING');
});

/* ============================ B. STOP race ============================ */

test('B1 inactive STOP allows a claim', async () => {
  await gs.clearGlobalStop();
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const res = await gs.beginInFlight({
    executionId: e,
    recipientId: r,
    campaignId: c,
    workerId: 'w1',
    allowRepeat: false,
  });
  assert.equal(res.ok, true);
});

test('B2 active STOP blocks claim and leaves no partial records', async () => {
  await gs.requestGlobalStop('active');
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const res = await gs.beginInFlight({
    executionId: e,
    recipientId: r,
    campaignId: c,
    workerId: 'w1',
    allowRepeat: false,
  });
  assert.equal(res.ok, false);
  assert.equal((res as any).reason, 'GLOBAL_STOP');
  assert.equal(await prisma.inFlightRequest.count({}), 0);
  assert.equal(await prisma.recipientSendClaim.count({}), 0);
});

test('B3 STOP recheck inside transaction blocks a claim (race mechanism)', async () => {
  // Simulate STOP landing before the transaction's recheck by activating first;
  // the in-transaction re-read is what prevents an unsafe claim.
  await gs.requestGlobalStop('race');
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const res = await gs.beginInFlight({
    executionId: e,
    recipientId: r,
    campaignId: c,
    workerId: 'w1',
    allowRepeat: false,
  });
  assert.equal((res as any).reason, 'GLOBAL_STOP');
  assert.equal(await prisma.inFlightRequest.count({}), 0);
});

/* ============================ C. Duplicate ============================ */

test('C1 same campaign+recipient cannot be claimed twice', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e1 = await mkExecution(c);
  const e2 = await mkExecution(c);
  const a = await gs.beginInFlight({ executionId: e1, recipientId: r, campaignId: c, workerId: 'w1', allowRepeat: false });
  const b = await gs.beginInFlight({ executionId: e2, recipientId: r, campaignId: c, workerId: 'w2', allowRepeat: false });
  assert.equal(a.ok, true);
  assert.equal(b.ok, false);
  assert.equal((b as any).reason, 'DUPLICATE');
});

test('C2 concurrent duplicate claims yield exactly one winner', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const results = await Promise.all([
    gs.beginInFlight({ executionId: e, recipientId: r, campaignId: c, workerId: 'w1', allowRepeat: false }),
    gs.beginInFlight({ executionId: e, recipientId: r, campaignId: c, workerId: 'w2', allowRepeat: false }),
  ]);
  const ok = results.filter((x) => x.ok).length;
  assert.equal(ok, 1);
});

test('C3 cross-execution duplicate blocked when allowRepeat=false', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e1 = await mkExecution(c);
  const e2 = await mkExecution(c);
  await gs.beginInFlight({ executionId: e1, recipientId: r, campaignId: c, workerId: 'w1', allowRepeat: false });
  const b = await gs.beginInFlight({ executionId: e2, recipientId: r, campaignId: c, workerId: 'w2', allowRepeat: false });
  assert.equal((b as any).reason, 'DUPLICATE');
});

test('C4 allowRepeat=true bypasses the claim but NOT the STOP gate', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c, { allowRepeat: true });
  await mkExecRecipient(e, r);
  await gs.requestGlobalStop('stop');
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.allowed, false);
  assert.equal(d.code, 'GLOBAL_STOP');
});

/* ============================ D. Consent / suppression ============================ */

test('D1 only GRANTED consent passes the gate', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r);
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.allowed, true);
});

test('D2 missing consent fails closed', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient(null);
  const e = await mkExecution(c);
  await mkExecRecipient(e, r);
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.code, 'CONSENT_REQUIRED');
});

test('D3 unknown consent value fails closed', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('MAYBE');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r);
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.code, 'CONSENT_REQUIRED');
});

test('D4 suppressed recipient is blocked', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r);
  await prisma.recipientSuppression.create({ data: { recipientId: r, reason: 'opt-out' } });
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.code, 'SUPPRESSED');
});

test('D5 suppression enforced across executions', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e1 = await mkExecution(c);
  const e2 = await mkExecution(c);
  await mkExecRecipient(e1, r);
  await mkExecRecipient(e2, r);
  await prisma.recipientSuppression.create({ data: { recipientId: r, reason: 'opt-out' } });
  assert.equal((await gate.evaluateDeliveryGate({ executionId: e1, recipientId: r })).code, 'SUPPRESSED');
  assert.equal((await gate.evaluateDeliveryGate({ executionId: e2, recipientId: r })).code, 'SUPPRESSED');
});

test('D6 gate read failure fails closed (STOP_STATE_UNKNOWN)', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r);
  const orig = prisma.globalStop.findUnique;
  (prisma.globalStop as any).findUnique = async () => {
    throw new Error('db down');
  };
  try {
    const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
    assert.equal(d.code, 'STOP_STATE_UNKNOWN');
  } finally {
    (prisma.globalStop as any).findUnique = orig;
  }
});

test('D7 AMBIGUOUS recipient without provider id is blocked by the gate', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r, { status: 'AMBIGUOUS', providerMessageId: null });
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.allowed, false);
  assert.equal(d.code, 'AMBIGUOUS');
});

test('D8 AMBIGUOUS recipient with provider id is blocked by the gate', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r, { status: 'AMBIGUOUS', providerMessageId: 'p1' });
  const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
  assert.equal(d.allowed, false);
  assert.ok(d.code === 'AMBIGUOUS' || d.code === 'DUPLICATE_DELIVERY');
});

/* ============================ E. Execution states ============================ */

test('E1 PENDING execution is runnable', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c, { status: 'PENDING' });
  await mkExecRecipient(e, r);
  assert.equal((await gate.evaluateDeliveryGate({ executionId: e, recipientId: r })).allowed, true);
});

for (const st of ['PAUSED', 'STOPPED', 'CANCELLED', 'COMPLETED']) {
  test(`E2 ${st} execution is not runnable`, async () => {
    const c = await mkCampaign();
    const r = await mkRecipient('GRANTED');
    const e = await mkExecution(c, { status: st });
    await mkExecRecipient(e, r);
    const d = await gate.evaluateDeliveryGate({ executionId: e, recipientId: r });
    assert.equal(d.code, 'EXECUTION_NOT_RUNNABLE');
  });
}

test('E3 pause/stop transitions work; terminal STOP cannot resume', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'RUNNING' });
  await util.markExecutionPaused(prisma, e);
  assert.equal((await prisma.campaignExecution.findUnique({ where: { id: e } }))!.status, 'PAUSED');
  await util.markExecutionStopped(prisma, e);
  assert.equal((await prisma.campaignExecution.findUnique({ where: { id: e } }))!.status, 'STOPPED');
  await assert.rejects(() => util.retryExecution(prisma, e));
});

test('E4 FAILED execution can be retried to PENDING', async () => {
  const c = await mkCampaign();
  const e = await mkExecution(c, { status: 'FAILED' });
  await util.retryExecution(prisma, e);
  assert.equal((await prisma.campaignExecution.findUnique({ where: { id: e } }))!.status, 'PENDING');
});

test('E5 invalid execution / recipient ids are rejected', async () => {
  const d1 = await gate.evaluateDeliveryGate({ executionId: 'nope', recipientId: 'nope' });
  assert.equal(d1.code, 'EXECUTION_NOT_RUNNABLE');
  const c = await mkCampaign();
  const e = await mkExecution(c);
  const d2 = await gate.evaluateDeliveryGate({ executionId: e, recipientId: 'missing' });
  assert.equal(d2.code, 'RECIPIENT_INELIGIBLE');
});

/* ============================ F. In-flight / ambiguous ============================ */

test('F1 beginInFlight creates IN_FLIGHT; settle COMPLETED updates it', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  const res = await gs.beginInFlight({ executionId: e, recipientId: r, campaignId: c, workerId: 'w1', allowRepeat: false });
  const row = await prisma.inFlightRequest.findUnique({ where: { id: (res as any).id } });
  assert.equal(row!.state, 'IN_FLIGHT');
  await gs.settleInFlight((res as any).id, 'COMPLETED');
  assert.equal((await prisma.inFlightRequest.findUnique({ where: { id: (res as any).id } }))!.state, 'COMPLETED');
});

test('F2 crashed in-flight becomes AMBIGUOUS and recipient is marked AMBIGUOUS', async () => {
  const c = await mkCampaign();
  const r = await mkRecipient('GRANTED');
  const e = await mkExecution(c);
  await mkExecRecipient(e, r, { status: 'RUNNING' });
  const res = await gs.beginInFlight({ executionId: e, recipientId: r, campaignId: c, workerId: 'w1', allowRepeat: false });
  await prisma.inFlightRequest.update({
    where: { id: (res as any).id },
    data: { startedAt: new Date(Date.now() - 60_000) },
  });
  const recovered = await gs.recoverCrashedInFlight(30_000);
  assert.equal(recovered, 1);
  assert.equal((await prisma.inFlightRequest.findUnique({ where: { id: (res as any).id } }))!.state, 'AMBIGUOUS');
  const rec = await prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId: e, recipientId: r } },
  });
  assert.equal(rec!.status, 'AMBIGUOUS');
});

/* ============================ G. Cooldown / breaker ============================ */

test('G1 429 cooldown persists with retryAfter', async () => {
  await cool.setProviderCooldown('429', 429, 120);
  const s = await cool.getCooldownState();
  assert.equal(s!.reason, '429');
  assert.equal(s!.retryAfterSeconds, 120);
  assert.equal(s!.hasRetryAfter, true);
});

test('G2 active cooldown blocks eligibility', async () => {
  await cool.setProviderCooldown('429', 429, 120);
  const e = await cool.checkProviderEligibility();
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'provider-cooldown');
});

test('G3 expired cooldown permits evaluation', async () => {
  await cool.setProviderCooldown('429', 429, 120);
  await prisma.providerState.update({
    where: { id: 'singleton' },
    data: { cooldownExpiresAt: new Date(Date.now() - 1000) },
  });
  assert.equal(await cool.getCooldownState(), null);
  assert.equal((await cool.checkProviderEligibility()).eligible, true);
});

test('G4 409 cooldown persists with reason 409', async () => {
  await cool.setProviderCooldown('409', 409);
  const s = await cool.getCooldownState();
  assert.equal(s!.reason, '409');
});

test('G5 401/403 do not trip the circuit breaker', async () => {
  await cool.updateProviderCircuitBreaker(false, 401);
  const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
  assert.equal(row!.breakerState, 'closed');
  assert.equal(row!.breakerConsecutiveFailures, 0);
});

test('G6 cooldown read failure does not silently bypass safety', async () => {
  const orig = prisma.providerState.findUnique;
  (prisma.providerState as any).findUnique = async () => {
    throw new Error('db down');
  };
  try {
    await assert.rejects(() => cool.checkProviderEligibility());
  } finally {
    (prisma.providerState as any).findUnique = orig;
  }
});