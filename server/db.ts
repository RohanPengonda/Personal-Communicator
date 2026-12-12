import Database from 'better-sqlite3-multiple-ciphers';
import { existsSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { deriveSqliteKeyHex, getDataKey, keyFilePath } from './dataKey.ts';

const dbPath = path.resolve(process.cwd(), 'communication_agent.db');
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

type RawDatabase = InstanceType<typeof Database>;

export interface DatabaseApi {
  get<T = any>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number; lastID: number }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    mode TEXT NOT NULL,
    mode_label TEXT NOT NULL,
    duration_seconds INTEGER NOT NULL,
    context_prompt TEXT NOT NULL,
    target_audience TEXT,
    transcript TEXT NOT NULL,
    score REAL NOT NULL,
    utterances_json TEXT NOT NULL,
    metrics_json TEXT NOT NULL,
    replays_json TEXT NOT NULL,
    why_coaching_json TEXT NOT NULL,
    attempt_number INTEGER DEFAULT 1,
    previous_attempt_id TEXT,
    deltas_json TEXT,
    one_thing_to_practice TEXT NOT NULL,
    media_url TEXT,
    media_kind TEXT,
    evaluation_source TEXT,
    word_timings_json TEXT,
    interview_qa_json TEXT
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    utterances_json TEXT NOT NULL
  );

  -- Auth state lives in SQLite so logouts revoke cookies and failed-login
  -- lockouts survive a server restart (and work across server processes).
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_lockouts (
    ip TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    locked_until INTEGER NOT NULL
  );
`;

// Progress and History queries filter/sort by these columns. Without them,
// every stats request degrades into a full table scan as history grows.
const INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_sessions_timestamp ON sessions(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_mode_timestamp ON sessions(mode, timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_score ON sessions(score DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_source_mode_timestamp
    ON sessions(evaluation_source, mode, timestamp DESC);
`;

let dbInstance: DatabaseApi | null = null;
let rawInstance: RawDatabase | null = null;

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function applyKey(raw: RawDatabase, keyHex: string) {
  // Pin the cipher scheme so a future release does not silently pick a
  // different default and make existing databases unreadable.
  raw.pragma("cipher = 'sqlcipher'");
  raw.pragma(`key = "x'${keyHex}'"`);
}

function openEncryptedDatabase(file: string): RawDatabase {
  const raw = new Database(file);
  applyKey(raw, deriveSqliteKeyHex(getDataKey()));
  try {
    // Opening alone may not verify the key; force a read against page 1.
    raw.prepare('SELECT count(*) AS count FROM sqlite_master').get();
  } catch (error) {
    try {
      raw.close();
    } catch {
      // Ignore a secondary close failure.
    }
    throw new Error(
      `Could not unlock the encrypted database at ${file}. ` +
        `Check DB_ENCRYPTION_KEY and ${keyFilePath()}. (${(error as Error).message})`
    );
  }
  return raw;
}

function wrapRawDatabase(raw: RawDatabase): DatabaseApi {
  return {
    get: async (sql, params = []) => raw.prepare(sql).get(...params) as any,
    all: async (sql, params = []) => raw.prepare(sql).all(...params) as any[],
    run: async (sql, params = []) => {
      const result = raw.prepare(sql).run(...params);
      return { changes: result.changes, lastID: Number(result.lastInsertRowid) };
    },
    exec: async (sql) => {
      raw.exec(sql);
    },
    close: async () => {
      raw.close();
    }
  };
}

async function readFileHeader(file: string): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function ensureEncryptedDatabaseFile(file: string) {
  if (!existsSync(file)) return;
  const header = await readFileHeader(file);
  if (header.length === 0) {
    // A zero-byte leftover would not initialize as an encrypted database.
    await rm(file, { force: true });
    return;
  }
  if (header.length >= SQLITE_HEADER.length && header.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    console.warn('[security] Migrating the plaintext database to encrypted storage...');
    await migratePlaintextToEncrypted(file, deriveSqliteKeyHex(getDataKey()));
    console.log('[security] Database encryption migration complete.');
    return;
  }

  // Never generate a fresh key for an already-encrypted database: that would
  // silently replace the only way to read the data with a key that cannot.
  if (!process.env.DB_ENCRYPTION_KEY?.trim() && !existsSync(keyFilePath())) {
    throw new Error(
      `The database at ${file} is encrypted, but ${keyFilePath()} is missing. ` +
        'Restore the key file or set DB_ENCRYPTION_KEY to the secret used to create it.'
    );
  }
}

// Convert an existing unencrypted SQLite file into a SQLCipher database. The
// original is only replaced after every table count and an integrity check
// pass, so a failed migration leaves the old file untouched.
export async function migratePlaintextToEncrypted(file: string, keyHex: string): Promise<void> {
  const temp = `${file}.${process.pid}.${Date.now()}.enc-tmp`;
  let source: RawDatabase | null = null;
  let target: RawDatabase | null = null;

  try {
    const sourceDb = new Database(file);
    source = sourceDb;
    // Fold any WAL contents back into the main file before copying it.
    sourceDb.pragma('journal_mode = WAL');
    sourceDb.pragma('wal_checkpoint(TRUNCATE)');
    sourceDb.pragma('journal_mode = DELETE');

    const targetDb = new Database(temp);
    target = targetDb;
    applyKey(targetDb, keyHex);
    targetDb.pragma('journal_mode = DELETE');

    const objects = sourceDb
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name`
      )
      .all() as Array<{ type: string; name: string; sql: string }>;

    for (const object of objects) targetDb.exec(object.sql);

    const tables = objects.filter((object) => object.type === 'table');
    for (const table of tables) {
      const name = quoteIdentifier(table.name);
      const columns = (sourceDb.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>)
        .map((column) => column.name);
      if (columns.length === 0) continue;

      const rows = sourceDb.prepare(`SELECT * FROM ${name}`).all() as Array<Record<string, unknown>>;
      if (rows.length === 0) continue;

      const insert = targetDb.prepare(
        `INSERT INTO ${name} (${columns.map(quoteIdentifier).join(', ')}) ` +
          `VALUES (${columns.map(() => '?').join(', ')})`
      );
      const copy = targetDb.transaction((batch: Array<Record<string, unknown>>) => {
        for (const row of batch) insert.run(...columns.map((column) => row[column]));
      });
      copy(rows);
    }

    const integrity = targetDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
    if (integrity[0]?.integrity_check !== 'ok') {
      throw new Error(`Encrypted database failed its integrity check: ${integrity[0]?.integrity_check ?? 'unknown'}`);
    }

    for (const table of tables) {
      const name = quoteIdentifier(table.name);
      const expected = (sourceDb.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get() as { count: number }).count;
      const actual = (targetDb.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get() as { count: number }).count;
      if (expected !== actual) {
        throw new Error(`Encrypted database row count mismatch for ${table.name}.`);
      }
    }

    sourceDb.close();
    source = null;
    targetDb.close();
    target = null;

    const backup = `${file}.plaintext-backup`;
    await rm(backup, { force: true });
    await rm(`${file}-wal`, { force: true });
    await rm(`${file}-shm`, { force: true });
    await rename(file, backup);
    try {
      await rename(temp, file);
    } catch (error) {
      await rename(backup, file).catch(() => {});
      throw error;
    }
    // The encrypted copy is in place, so the plaintext backup must not linger.
    await rm(backup, { force: true });
    await rm(`${temp}-wal`, { force: true });
    await rm(`${temp}-shm`, { force: true });
  } catch (error) {
    try {
      source?.close();
    } catch {
      // Ignore close failures while handling the original error.
    }
    try {
      target?.close();
    } catch {
      // Ignore close failures while handling the original error.
    }
    await rm(temp, { force: true }).catch(() => {});
    await rm(`${temp}-wal`, { force: true }).catch(() => {});
    await rm(`${temp}-shm`, { force: true }).catch(() => {});
    throw error;
  }
}

function ensureColumns(raw: RawDatabase) {
  const columns = raw.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
  const existing = new Set(columns.map((column) => column.name));
  if (!existing.has('media_url')) raw.exec('ALTER TABLE sessions ADD COLUMN media_url TEXT');
  if (!existing.has('media_kind')) raw.exec('ALTER TABLE sessions ADD COLUMN media_kind TEXT');
  if (!existing.has('evaluation_source')) raw.exec('ALTER TABLE sessions ADD COLUMN evaluation_source TEXT');
  if (!existing.has('word_timings_json')) raw.exec('ALTER TABLE sessions ADD COLUMN word_timings_json TEXT');
  if (!existing.has('interview_qa_json')) raw.exec('ALTER TABLE sessions ADD COLUMN interview_qa_json TEXT');
}

export async function getDb(): Promise<DatabaseApi> {
  if (!dbInstance) {
    await ensureEncryptedDatabaseFile(dbPath);
    const raw = openEncryptedDatabase(dbPath);
    raw.pragma('journal_mode = WAL');
    rawInstance = raw;
    dbInstance = wrapRawDatabase(raw);
  }
  return dbInstance;
}

export async function initDatabase() {
  await getDb();
  if (!rawInstance) throw new Error('Database connection is not available.');
  rawInstance.exec(SCHEMA_SQL);
  ensureColumns(rawInstance);
  rawInstance.exec(INDEX_SQL);
}
