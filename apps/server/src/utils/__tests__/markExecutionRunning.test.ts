import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { markExecutionRunning } from '../campaignExecution.util';
import { execSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const TEST_DB_PATH = path.join(os.tmpdir(), `markexec-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
const TEST_DB_URL = `file:${TEST_DB_PATH}`;

describe('markExecutionRunning lifecycle', () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    execSync('npx prisma db push --schema=prisma/schema.prisma --skip-generate', {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: TEST_DB_URL },
      stdio: 'pipe',
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
    try { fs.unlinkSync(TEST_DB_PATH); } catch {}
  });

  async function makeExec(status: string, startedAt: Date | null = null) {
    const campaign = await prisma.campaign.create({ data: { name: 'c', status: 'READY' } });
    const exec = await prisma.campaignExecution.create({
      data: { campaignId: campaign.id, status, scheduledAt: new Date(), startedAt, messageBody: 'body' },
    });
    return exec;
  }

  it('PENDING -> RUNNING succeeds and sets startedAt', async () => {
    const exec = await makeExec('PENDING', null);
    const updated = await markExecutionRunning(prisma, exec.id);
    expect(updated.status).toBe('RUNNING');
    expect(updated.startedAt).not.toBeNull();
  });

  it('PAUSED -> RUNNING succeeds and preserves startedAt', async () => {
    const original = new Date('2026-01-01T00:00:00.000Z');
    const exec = await makeExec('PAUSED', original);
    const updated = await markExecutionRunning(prisma, exec.id);
    expect(updated.status).toBe('RUNNING');
    expect(updated.startedAt?.toISOString()).toBe(original.toISOString());
  });

  it('RUNNING -> RUNNING rejected', async () => {
    const exec = await makeExec('RUNNING', new Date());
    await expect(markExecutionRunning(prisma, exec.id)).rejects.toThrow(/Cannot transition/);
  });

  it('STOPPED -> RUNNING rejected', async () => {
    const exec = await makeExec('STOPPED', null);
    await expect(markExecutionRunning(prisma, exec.id)).rejects.toThrow(/Cannot transition/);
  });

  it('COMPLETED -> RUNNING rejected', async () => {
    const exec = await makeExec('COMPLETED', null);
    await expect(markExecutionRunning(prisma, exec.id)).rejects.toThrow(/Cannot transition/);
  });

  it('attemptCount increments', async () => {
    const exec = await makeExec('PENDING', null);
    const updated = await markExecutionRunning(prisma, exec.id);
    expect(updated.attemptCount).toBe(1);
  });

  it('concurrent calls do not corrupt state', async () => {
    const exec = await makeExec('PENDING', null);
    const results = await Promise.allSettled([
      markExecutionRunning(prisma, exec.id),
      markExecutionRunning(prisma, exec.id),
    ]);
    const successes = results.filter((r) => r.status === 'fulfilled');
    expect(successes.length).toBe(1);
    const final = await prisma.campaignExecution.findUnique({ where: { id: exec.id } });
    expect(final?.status).toBe('RUNNING');
  });
});
