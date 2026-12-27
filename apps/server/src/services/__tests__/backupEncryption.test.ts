import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import {
  loadBackupEncryptionConfig,
  encryptBackupArchive,
  decryptBackupArchive,
  isEncryptedBackupFile,
} from '../backup/backupEncryption';
import { BackupError } from '../backup/backup.types';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'enc-test-'));
}

describe('backupEncryption', () => {
  let dir: string;
  let plainPath: string;
  let encPath: string;
  let decPath: string;

  beforeEach(() => {
    dir = tmpDir();
    plainPath = path.join(dir, 'plain.bin');
    encPath = path.join(dir, 'enc.bin');
    decPath = path.join(dir, 'dec.bin');
    fs.writeFileSync(plainPath, crypto.randomBytes(1234));
    process.env.BACKUP_ENCRYPTION_MASTER_KEY = KEY;
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;
  });

  afterEach(() => {
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY;
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round trip encrypt/decrypt', () => {
    const cfg = loadBackupEncryptionConfig();
    const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(plainPath)).digest('hex');
    encryptBackupArchive({ plaintextPath: plainPath, outputPath: encPath, backupId: 'backup-1', createdAt: new Date().toISOString(), manifestSha256: manifestSha, config: cfg });
    expect(isEncryptedBackupFile(encPath)).toBe(true);
    const r = decryptBackupArchive({ encryptedPath: encPath, outputPath: decPath, config: cfg });
    expect(r.backupId).toBe('backup-1');
    expect(fs.readFileSync(decPath)).toEqual(fs.readFileSync(plainPath));
  });

  it('wrong master key fails', () => {
    const cfg = loadBackupEncryptionConfig();
    const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(plainPath)).digest('hex');
    encryptBackupArchive({ plaintextPath: plainPath, outputPath: encPath, backupId: 'backup-1', createdAt: new Date().toISOString(), manifestSha256: manifestSha, config: cfg });
    process.env.BACKUP_ENCRYPTION_MASTER_KEY = KEY2;
    const cfg2 = loadBackupEncryptionConfig();
    expect(() => decryptBackupArchive({ encryptedPath: encPath, outputPath: decPath, config: cfg2 })).toThrow(BackupError);
  });

  it('tampered ciphertext fails', () => {
    const cfg = loadBackupEncryptionConfig();
    const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(plainPath)).digest('hex');
    encryptBackupArchive({ plaintextPath: plainPath, outputPath: encPath, backupId: 'backup-1', createdAt: new Date().toISOString(), manifestSha256: manifestSha, config: cfg });
    const buf = fs.readFileSync(encPath);
    // flip a byte in ciphertext region (after header)
    const idx = buf.length - 10;
    buf[idx] = buf[idx] ^ 0xff;
    fs.writeFileSync(encPath, buf);
    expect(() => decryptBackupArchive({ encryptedPath: encPath, outputPath: decPath, config: cfg })).toThrow(BackupError);
  });

  it('truncated archive fails', () => {
    const cfg = loadBackupEncryptionConfig();
    const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(plainPath)).digest('hex');
    encryptBackupArchive({ plaintextPath: plainPath, outputPath: encPath, backupId: 'backup-1', createdAt: new Date().toISOString(), manifestSha256: manifestSha, config: cfg });
    const buf = fs.readFileSync(encPath);
    fs.writeFileSync(encPath, buf.subarray(0, buf.length - 5));
    expect(() => decryptBackupArchive({ encryptedPath: encPath, outputPath: decPath, config: cfg })).toThrow(BackupError);
  });

  it('missing master key fails', () => {
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY;
    expect(() => loadBackupEncryptionConfig()).toThrow(BackupError);
  });

  it('invalid master key fails', () => {
    process.env.BACKUP_ENCRYPTION_MASTER_KEY = 'short';
    expect(() => loadBackupEncryptionConfig()).toThrow(BackupError);
  });

  it('rotation: old backup decryptable with previous key', () => {
    const cfg = loadBackupEncryptionConfig();
    const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(plainPath)).digest('hex');
    encryptBackupArchive({ plaintextPath: plainPath, outputPath: encPath, backupId: 'backup-old', createdAt: new Date().toISOString(), manifestSha256: manifestSha, config: cfg });
    // rotate
    process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS = KEY;
    process.env.BACKUP_ENCRYPTION_MASTER_KEY = KEY2;
    const cfg2 = loadBackupEncryptionConfig();
    const r = decryptBackupArchive({ encryptedPath: encPath, outputPath: decPath, config: cfg2 });
    expect(r.backupId).toBe('backup-old');
    // new backup with new key
    const encPath2 = path.join(dir, 'enc2.bin');
    const decPath2 = path.join(dir, 'dec2.bin');
    const manifestSha2 = crypto.createHash('sha256').update(fs.readFileSync(plainPath)).digest('hex');
    encryptBackupArchive({ plaintextPath: plainPath, outputPath: encPath2, backupId: 'backup-new', createdAt: new Date().toISOString(), manifestSha256: manifestSha2, config: cfg2 });
    const r2 = decryptBackupArchive({ encryptedPath: encPath2, outputPath: decPath2, config: cfg2 });
    expect(r2.backupId).toBe('backup-new');
    // remove previous key -> old backup fails
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;
    const cfg3 = loadBackupEncryptionConfig();
    expect(() => decryptBackupArchive({ encryptedPath: encPath, outputPath: decPath, config: cfg3 })).toThrow(BackupError);
  });
});
