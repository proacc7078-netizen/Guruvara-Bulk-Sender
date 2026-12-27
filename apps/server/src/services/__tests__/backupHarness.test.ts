import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `backup-harness-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
const backupDir = path.join(tmpdir(), `backup-harness-backups-${process.pid}-${Date.now()}`);
const protectedDbs = [
  path.join(repoRoot, 'prisma', 'data', 'japa.db'),
  path.join(repoRoot, 'prisma', 'data', 'japa-before-phase1-20261210-221225.db'),
];

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('Phase 10B.6B.4R Batch1 backup harness isolation', () => {
  const protectedHashesBefore: Record<string, string> = {};
  beforeAll(() => {
    for (const p of protectedDbs) {
      if (fs.existsSync(p)) protectedHashesBefore[p] = sha256(p);
    }
    if (!databasePath.startsWith(tmpdir()) || !backupDir.startsWith(tmpdir())) {
      throw new Error('Refusing non-temp paths');
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.BACKUP_DIR = backupDir;
    fs.mkdirSync(backupDir, { recursive: true });
    execFileSync(process.execPath, [
      path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
      'db', 'push', '--schema', path.join(repoRoot, 'prisma', 'schema.prisma'),
      '--skip-generate', '--accept-data-loss',
    ], { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' });
  }, 120_000);

  it('PRAGMA database_list points at disposable db', async () => {
    const { PrismaClient } = await import('@prisma/client');
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const rows: any[] = await prisma.$queryRawUnsafe('PRAGMA database_list');
    const main = rows.find((r) => r.name === 'main');
    expect(main).toBeTruthy();
    expect(String(main.file).toLowerCase()).toContain(path.basename(databasePath).toLowerCase());
    await prisma.$disconnect();
  });

  it('protected db hashes unchanged', () => {
    for (const p of protectedDbs) {
      if (fs.existsSync(p)) {
        expect(sha256(p)).toBe(protectedHashesBefore[p]);
      }
    }
  });

  afterAll(() => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { rmSync(`${databasePath}${suffix}`, { force: true }); } catch { /* ignore */ }
    }
    try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
});