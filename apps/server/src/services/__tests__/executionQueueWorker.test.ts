/**
 * ExecutionQueueWorker tests.
 *
 * Verified seams in the current source (no production code is changed):
 * - ExecutionQueueWorker is constructed with `{ prisma }` and driven
 *   through its public processCycle() / finalizeTerminalExecutions().
 * - There is no delivery-service or adapter injection point on the
 *   worker. Both ExecutionDeliveryService and CampaignProtectionService
 *   resolve the adapter through whatsappProviderRegistry.getAdapter(),
 *   so the registry is pointed at the real MockWhatsAppAdapter for the
 *   duration of each test and restored afterwards.
 * - All persistence goes to a disposable SQLite file in the OS temp
 *   directory, created with `prisma db push --skip-generate`.
 *   WHATSAPP_PROVIDER=none is set as a fail-safe so no real provider
 *   can be contacted even if the registry patch were missed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

type WorkerInstance = InstanceType<typeof import('../executionQueueWorker').ExecutionQueueWorker>;
type MockAdapterInstance = InstanceType<typeof import('../whatsapp/mockWhatsAppAdapter').MockWhatsAppAdapter>;
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `executionQueueWorker-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let worker: WorkerInstance;
let adapter: MockAdapterInstance;
let MockWhatsAppAdapterCtor: typeof import('../whatsapp/mockWhatsAppAdapter').MockWhatsAppAdapter;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let sequence = 0;

async function resetDatabase(): Promise<void> {
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.inFlightRequest.deleteMany({});
  await prisma.recipientSuppression.deleteMany({});
  await prisma.globalStop.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaignSchedule.deleteMany({});
  await prisma.recipientTag.deleteMany({});
  await prisma.campaignExecutionRecipient.deleteMany({});
  await prisma.campaignExecution.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.recipient.deleteMany({});
  await prisma.providerState.deleteMany({});
  await prisma.auditLog.deleteMany({});
}

async function seedExecution(recipientStatuses: string[]): Promise<{
  executionId: string;
  recipients: Array<{ recipientId: string; whatsappNumber: string }>;
}> {
  sequence += 1;
  const campaign = await prisma.campaign.create({
    data: { name: `executionQueueWorker test ${sequence}` },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'executionQueueWorker test body',
    },
  });

  const recipients: Array<{ recipientId: string; whatsappNumber: string }> = [];
  for (const status of recipientStatuses) {
    sequence += 1;
    const recipient = await prisma.recipient.create({
      data: {
        name: `Execution Queue Worker Recipient ${sequence}`,
        whatsappNumber: `155501${String(sequence).padStart(4, '0')}`,
        normalizedPhone: `executionQueueWorker-test-${process.pid}-${sequence}`,
        source: 'MANUAL',
        consentStatus: 'GRANTED',
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient.id,
        whatsappNumber: recipient.whatsappNumber,
        name: recipient.name,
        status,
      },
    });
    recipients.push({ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber });
  }
  return { executionId: execution.id, recipients };
}

async function executionStatus(executionId: string): Promise<string | undefined> {
  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  return execution?.status;
}

async function recipientRows(executionId: string) {
  return prisma.campaignExecutionRecipient.findMany({ where: { executionId } });
}

function sendTextCalls() {
  // MockWhatsAppAdapter records each send twice: once before the call
  // (no result) and once with the result. Count only completed sends.
  return adapter
    .getCallHistory()
    .filter(
      (call) =>
        (call.method === 'sendText' || call.method === 'sendMedia') &&
        call.result !== undefined,
    );
}

function completedSendCallsTo(whatsappNumber: string) {
  return sendTextCalls().filter((call) => call.args[0] === whatsappNumber);
}

describe('ExecutionQueueWorker', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.WHATSAPP_PROVIDER = 'none';

    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
        'db',
        'push',
        '--schema',
        path.join(repoRoot, 'prisma', 'schema.prisma'),
        '--skip-generate',
        '--accept-data-loss',
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: 'inherit',
      },
    );

    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

    const workerModule = await import('../executionQueueWorker');
    const mockModule = await import('../whatsapp/mockWhatsAppAdapter');
    const whatsappModule = await import('../whatsapp');

    MockWhatsAppAdapterCtor = mockModule.MockWhatsAppAdapter;
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;

    worker = new workerModule.ExecutionQueueWorker({ prisma });
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    adapter = new MockWhatsAppAdapterCtor();
    registry.getAdapter = () => adapter;
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) {
      registry.getAdapter = originalGetAdapter;
    }
    if (prisma) {
      await prisma.$disconnect();
    }
    // The worker imports the webhook service, which loads the singleton
    // prisma client against the same test DB; disconnect it too or the
    // temp file stays locked on Windows.
    try {
      const dbModule = await import('../../config/db');
      await dbModule.prisma.$disconnect();
    } catch {
      /* singleton may not have been loaded */
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${databasePath}${suffix}`, { force: true });
      } catch {
        /* temp file may linger briefly under Windows locks; harmless */
      }
    }
  });

  it('stops sending to later recipients after the execution is PAUSED following the first recipient', async () => {
    const seeded = await seedExecution(['PENDING', 'PENDING']);

    // Simulate an administrator pausing the execution while the first
    // provider send is in flight: the send itself still succeeds, but
    // the execution row is PAUSED before the worker moves on.
    const originalSendText = adapter.sendText.bind(adapter);
    adapter.sendText = async (recipientNumber: string, message: string) => {
      const result = await originalSendText(recipientNumber, message);
      await prisma.campaignExecution.update({
        where: { id: seeded.executionId },
        data: { status: 'PAUSED' },
      });
      return result;
    };

    const result = await worker.processCycle();

    expect(result.processed).toBe(1);
    expect(result.sent).toBe(1);
    expect(sendTextCalls()).toHaveLength(1);
    expect(await executionStatus(seeded.executionId)).toBe('PAUSED');

    const rows = await recipientRows(seeded.executionId);
    expect(rows.map((row) => row.status).sort()).toEqual(['PENDING', 'SENT']);
    const unsent = rows.find((row) => row.status === 'PENDING');
    expect(unsent).toBeDefined();
    expect(completedSendCallsTo(unsent!.whatsappNumber)).toHaveLength(0);

    // A later cycle must not resume delivery either: PAUSED executions
    // are excluded from the worker selection.
    const secondResult = await worker.processCycle();
    expect(secondResult.processed).toBe(0);
    expect(sendTextCalls()).toHaveLength(1);
    expect(await executionStatus(seeded.executionId)).toBe('PAUSED');
    expect((await recipientRows(seeded.executionId)).map((row) => row.status).sort()).toEqual([
      'PENDING',
      'SENT',
    ]);
  });

  it('does not finalise an execution that has an UNCERTAIN recipient', async () => {
    const seeded = await seedExecution(['PENDING', 'UNCERTAIN']);

    const result = await worker.processCycle();

    expect(result.sent).toBe(1);
    expect(result.executionCompleted).toBe(0);
    expect(result.executionFailed).toBe(0);
    expect(sendTextCalls()).toHaveLength(1);
    expect(sendTextCalls()[0].args[0]).toBe(seeded.recipients[0].whatsappNumber);

    const rows = await recipientRows(seeded.executionId);
    const byRecipientId = new Map(rows.map((row) => [row.recipientId, row]));
    expect(byRecipientId.get(seeded.recipients[0].recipientId)?.status).toBe('SENT');
    expect(byRecipientId.get(seeded.recipients[1].recipientId)?.status).toBe('UNCERTAIN');

    expect(await executionStatus(seeded.executionId)).toBe('RUNNING');
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: seeded.executionId },
    });
    expect(execution?.completedAt).toBeNull();
    expect(execution?.failedAt).toBeNull();

    // The reconciliation sweep must reach the same conclusion.
    const reconciliation = await worker.finalizeTerminalExecutions();
    expect(reconciliation).toEqual({ completed: 0, failed: 0 });
    expect(await executionStatus(seeded.executionId)).toBe('RUNNING');
  });

  it('finalises the execution as COMPLETED when no recipient is UNCERTAIN', async () => {
    const seeded = await seedExecution(['PENDING', 'PENDING']);

    const result = await worker.processCycle();

    expect(result.processed).toBe(2);
    expect(result.sent).toBe(2);
    expect(result.executionCompleted).toBe(1);
    expect(result.executionFailed).toBe(0);

    for (const recipient of seeded.recipients) {
      expect(completedSendCallsTo(recipient.whatsappNumber)).toHaveLength(1);
    }

    const rows = await recipientRows(seeded.executionId);
    expect(rows.map((row) => row.status).sort()).toEqual(['SENT', 'SENT']);

    expect(await executionStatus(seeded.executionId)).toBe('COMPLETED');
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: seeded.executionId },
    });
    expect(execution?.completedAt).not.toBeNull();
    expect(execution?.failedAt).toBeNull();
  });
});
