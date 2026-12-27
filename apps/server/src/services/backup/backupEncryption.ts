import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { BackupError } from './backup.types';

const MAGIC = 'JAPA_BACKUP_V2_ENCRYPTED';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_LENGTH_PREFIX_BYTES = 4;

export interface BackupMasterKey {
  keyId: string;
  key: Buffer;
}

export interface EncryptedBackupHeader {
  magic: string;
  formatVersion: number;
  backupId: string;
  createdAt: string;
  algorithm: string;
  keyId: string;
  keyNonce: string;
  wrappedKey: string;
  contentNonce: string;
  contentTag: string;
  manifestSha256: string;
  plaintextSize: number;
  plaintextSha256: string;
}

export interface BackupEncryptionConfig {
  current: BackupMasterKey;
  previous: BackupMasterKey[];
}

function parseKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === KEY_BYTES) return buf;
  } catch {
    // fall through
  }
  throw new BackupError('BACKUP_ENCRYPTION_KEY_INVALID', 'Backup encryption key must be 32 bytes (base64 or hex)', 500);
}

function keyIdFor(key: Buffer): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function readKeyFromEnvOrFile(env: NodeJS.ProcessEnv, envName: string, fileEnvName: string): Buffer | null {
  const raw = env[envName];
  if (raw && raw.trim().length > 0) return parseKey(raw);
  const filePath = env[fileEnvName];
  if (filePath && filePath.trim().length > 0) {
    try {
      return parseKey(fs.readFileSync(filePath.trim(), 'utf8'));
    } catch {
      throw new BackupError('BACKUP_ENCRYPTION_KEY_UNREADABLE', `Could not read backup encryption key file: ${filePath}`, 500);
    }
  }
  return null;
}

export function loadBackupEncryptionConfig(env: NodeJS.ProcessEnv = process.env): BackupEncryptionConfig {
  const currentKey = readKeyFromEnvOrFile(env, 'BACKUP_ENCRYPTION_MASTER_KEY', 'BACKUP_ENCRYPTION_MASTER_KEY_FILE');
  if (!currentKey) {
    throw new BackupError('BACKUP_ENCRYPTION_KEY_MISSING', 'BACKUP_ENCRYPTION_MASTER_KEY (or _FILE) is required for encrypted backups', 500);
  }
  const keys: BackupMasterKey[] = [{ keyId: keyIdFor(currentKey), key: currentKey }];
  const previousRaw = readKeyFromEnvOrFile(env, 'BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS', 'BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS_FILE');
  if (previousRaw) {
    keys.push({ keyId: keyIdFor(previousRaw), key: previousRaw });
  }
  return { current: keys[0], previous: keys.slice(1) };
}

export function allBackupMasterKeys(config: BackupEncryptionConfig): BackupMasterKey[] {
  return [config.current, ...config.previous];
}

export type EncryptedArchiveInspection =
  | { kind: 'plaintext' }
  | { kind: 'encrypted' }
  | { kind: 'incomplete'; reason: string };

/**
 * Classifies the on-disk archive without decrypting it.
 *
 * A plaintext tar.gz starts with gzip/tar magic, whose first four bytes never
 * form a plausible 4-byte header length. If the first four bytes do encode a
 * plausible header length but the file ends before that header is complete, the
 * archive is an interrupted encrypted write — never legacy plaintext. This
 * prevents a truncated encrypted backup from being misclassified as a plaintext
 * backup (which would otherwise make an explicit legacy opt-in able to probe it).
 */
export function inspectEncryptedArchive(filePath: string): EncryptedArchiveInspection {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size < HEADER_LENGTH_PREFIX_BYTES) return { kind: 'plaintext' };

    const lenBuf = Buffer.alloc(HEADER_LENGTH_PREFIX_BYTES);
    fs.readSync(fd, lenBuf, 0, HEADER_LENGTH_PREFIX_BYTES, 0);
    const headerLen = lenBuf.readUInt32BE(0);
    if (headerLen <= 0 || headerLen > 1024 * 1024) return { kind: 'plaintext' };
    if (size < HEADER_LENGTH_PREFIX_BYTES + headerLen) {
      return { kind: 'incomplete', reason: 'Encrypted backup header is truncated' };
    }

    const headerBuf = Buffer.alloc(headerLen);
    fs.readSync(fd, headerBuf, 0, headerLen, HEADER_LENGTH_PREFIX_BYTES);
    let parsed: { magic?: unknown };
    try {
      parsed = JSON.parse(headerBuf.toString('utf8')) as { magic?: unknown };
    } catch {
      return { kind: 'plaintext' };
    }
    if (parsed.magic !== MAGIC) return { kind: 'plaintext' };
    return { kind: 'encrypted' };
  } catch {
    return { kind: 'plaintext' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function isEncryptedBackupFile(filePath: string): boolean {
  return inspectEncryptedArchive(filePath).kind === 'encrypted';
}

export function encryptBackupArchive(options: {
  plaintextPath: string;
  outputPath: string;
  backupId: string;
  createdAt: string;
  manifestSha256: string;
  config: BackupEncryptionConfig;
}): { sizeBytes: number; sha256: string; keyId: string } {
  const { plaintextPath, outputPath, backupId, createdAt, manifestSha256, config } = options;
  const plaintext = fs.readFileSync(plaintextPath);
  const plaintextSha256 = crypto.createHash('sha256').update(plaintext).digest('hex');

  const dek = crypto.randomBytes(KEY_BYTES);
  const keyNonce = crypto.randomBytes(NONCE_BYTES);
  const contentNonce = crypto.randomBytes(NONCE_BYTES);

  // Wrap DEK with master key.
  const wrapCipher = crypto.createCipheriv(ALGORITHM, config.current.key, keyNonce);
  const wrapAad = `backup-keywrap:${config.current.keyId}:${backupId}:${createdAt}`;
  wrapCipher.setAAD(Buffer.from(wrapAad, 'utf8'));
  const wrapped = Buffer.concat([wrapCipher.update(dek), wrapCipher.final(), wrapCipher.getAuthTag()]);

  const header: EncryptedBackupHeader = {
    magic: MAGIC,
    formatVersion: 2,
    backupId,
    createdAt,
    algorithm: ALGORITHM,
    keyId: config.current.keyId,
    keyNonce: keyNonce.toString('base64'),
    wrappedKey: wrapped.toString('base64'),
    contentNonce: contentNonce.toString('base64'),
    contentTag: '',
    manifestSha256,
    plaintextSize: plaintext.length,
    plaintextSha256,
  };

  const contentAad = `japa-backup-v2:${backupId}:${manifestSha256}:${plaintext.length}`;
  const contentCipher = crypto.createCipheriv(ALGORITHM, dek, contentNonce);
  contentCipher.setAAD(Buffer.from(contentAad, 'utf8'));
  const ciphertext = Buffer.concat([contentCipher.update(plaintext), contentCipher.final()]);
  const contentTag = contentCipher.getAuthTag();
  header.contentTag = contentTag.toString('base64');

  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const lenBuf = Buffer.alloc(HEADER_LENGTH_PREFIX_BYTES);
  lenBuf.writeUInt32BE(headerBuf.length, 0);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, Buffer.concat([lenBuf, headerBuf, ciphertext]));

  const stat = fs.statSync(outputPath);
  return { sizeBytes: stat.size, sha256: crypto.createHash('sha256').update(fs.readFileSync(outputPath)).digest('hex'), keyId: config.current.keyId };
}

export function decryptBackupArchive(options: {
  encryptedPath: string;
  outputPath: string;
  config: BackupEncryptionConfig;
}): { backupId: string; manifestSha256: string; plaintextSha256: string } {
  const { encryptedPath, outputPath, config } = options;
  const data = fs.readFileSync(encryptedPath);
  if (data.length < HEADER_LENGTH_PREFIX_BYTES) {
    throw new BackupError('ARCHIVE_CORRUPTED', 'Encrypted backup is truncated', 400);
  }
  const headerLen = data.readUInt32BE(0);
  if (headerLen <= 0 || HEADER_LENGTH_PREFIX_BYTES + headerLen > data.length) {
    throw new BackupError('ARCHIVE_CORRUPTED', 'Encrypted backup header is invalid', 400);
  }
  const headerBuf = data.subarray(HEADER_LENGTH_PREFIX_BYTES, HEADER_LENGTH_PREFIX_BYTES + headerLen);
  const ciphertext = data.subarray(HEADER_LENGTH_PREFIX_BYTES + headerLen);
  let header: EncryptedBackupHeader;
  try {
    header = JSON.parse(headerBuf.toString('utf8')) as EncryptedBackupHeader;
  } catch {
    throw new BackupError('ARCHIVE_CORRUPTED', 'Encrypted backup header is not valid JSON', 400);
  }
  if (header.magic !== MAGIC) {
    throw new BackupError('ARCHIVE_NOT_ENCRYPTED', 'Backup is not an encrypted archive', 400);
  }

  const keys = allBackupMasterKeys(config);
  // Prefer the key whose id matches.
  const ordered = [...keys].sort((a, b) => (a.keyId === header.keyId ? -1 : b.keyId === header.keyId ? 1 : 0));

  let dek: Buffer | null = null;
  for (const mk of ordered) {
    try {
      const keyNonce = Buffer.from(header.keyNonce, 'base64');
      const wrapped = Buffer.from(header.wrappedKey, 'base64');
      if (wrapped.length < TAG_BYTES) continue;
      const wrappedCiphertext = wrapped.subarray(0, wrapped.length - TAG_BYTES);
      const wrappedTag = wrapped.subarray(wrapped.length - TAG_BYTES);
      const decipher = crypto.createDecipheriv(ALGORITHM, mk.key, keyNonce);
      const wrapAad = `backup-keywrap:${mk.keyId}:${header.backupId}:${header.createdAt}`;
      decipher.setAAD(Buffer.from(wrapAad, 'utf8'));
      decipher.setAuthTag(wrappedTag);
      dek = Buffer.concat([decipher.update(wrappedCiphertext), decipher.final()]);
      break;
    } catch {
      dek = null;
    }
  }
  if (!dek) {
    throw new BackupError('BACKUP_DECRYPTION_FAILED', 'Could not unwrap backup encryption key (wrong or missing key)', 400);
  }

  const contentNonce = Buffer.from(header.contentNonce, 'base64');
  const contentTag = Buffer.from(header.contentTag, 'base64');
  const contentAad = `japa-backup-v2:${header.backupId}:${header.manifestSha256}:${header.plaintextSize}`;
  let plaintext: Buffer;
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, dek, contentNonce);
    decipher.setAAD(Buffer.from(contentAad, 'utf8'));
    decipher.setAuthTag(contentTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupError('BACKUP_DECRYPTION_FAILED', 'Backup decryption failed (tampered or wrong key)', 400);
  }

  if (plaintext.length !== header.plaintextSize) {
    throw new BackupError('BACKUP_DECRYPTION_FAILED', 'Decrypted backup size mismatch', 400);
  }
  const actualSha = crypto.createHash('sha256').update(plaintext).digest('hex');
  if (actualSha !== header.plaintextSha256) {
    throw new BackupError('BACKUP_DECRYPTION_FAILED', 'Decrypted backup checksum mismatch', 400);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, plaintext);
  return { backupId: header.backupId, manifestSha256: header.manifestSha256, plaintextSha256: header.plaintextSha256 };
}