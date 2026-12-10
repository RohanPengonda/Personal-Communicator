import { createHmac, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// A single master secret protects the SQLite database and every recording.
// It comes from DB_ENCRYPTION_KEY when configured; otherwise a random key is
// generated once and kept next to the database so the app keeps working after
// a restart. Separate purpose-specific keys are derived from it so the same
// bytes are never reused for two different ciphers.
const KEY_FILE_NAME = 'communication_agent.key';
const PASSPHRASE_SALT = 'paic-data-key-v1';

let cached: Buffer | null = null;

export function dataKeyFromPassphrase(secret: string): Buffer {
  return scryptSync(secret, PASSPHRASE_SALT, 32);
}

export function deriveSqliteKeyHex(master: Buffer): string {
  return createHmac('sha256', master).update('paic-sqlite-v1').digest('hex');
}

export function deriveRecordingKey(master: Buffer): Buffer {
  return createHmac('sha256', master).update('paic-recordings-v1').digest();
}

export function keyFilePath(): string {
  return path.resolve(process.cwd(), KEY_FILE_NAME);
}

function readOrCreateKeyFile(): Buffer {
  const file = keyFilePath();
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/i.test(raw)) {
      throw new Error(
        `The encryption key file at ${file} is invalid. Expected 64 hex characters.`
      );
    }
    return Buffer.from(raw, 'hex');
  }

  const key = randomBytes(32);
  try {
    writeFileSync(file, `${key.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      // Another process won the race; use the key it wrote.
      return readOrCreateKeyFile();
    }
    throw error;
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows does not apply POSIX modes, but the file stays user-owned.
  }
  console.warn(
    `[security] Generated a local encryption key at ${file}. Keep this file private ` +
      'and back it up: without it the saved sessions and recordings cannot be read.'
  );
  return key;
}

export function getDataKey(): Buffer {
  if (cached) return cached;
  const configured = process.env.DB_ENCRYPTION_KEY?.trim();
  cached = configured ? dataKeyFromPassphrase(configured) : readOrCreateKeyFile();
  return cached;
}
