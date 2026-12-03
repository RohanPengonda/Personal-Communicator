import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import path from 'path';

const dbPath = path.resolve(process.cwd(), 'communication_agent.db');
let dbInstance: Database | null = null;

export async function getDb(): Promise<Database> {
  if (!dbInstance) {
    dbInstance = await open({ filename: dbPath, driver: sqlite3.Database });
    await dbInstance.exec('PRAGMA journal_mode = WAL;');
  }
  return dbInstance;
}

export async function initDatabase() {
  const db = await getDb();
  await db.exec(`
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
      evaluation_source TEXT,
      word_timings_json TEXT,
      interview_qa_json TEXT
    );
  `);

  // Existing databases were created before these columns were supported.
  const columns = await db.all('PRAGMA table_info(sessions)');
  if (!columns.some((column: any) => column.name === 'media_url')) {
    await db.exec('ALTER TABLE sessions ADD COLUMN media_url TEXT');
  }
  if (!columns.some((column: any) => column.name === 'evaluation_source')) {
    await db.exec('ALTER TABLE sessions ADD COLUMN evaluation_source TEXT');
  }
  if (!columns.some((column: any) => column.name === 'word_timings_json')) {
    await db.exec('ALTER TABLE sessions ADD COLUMN word_timings_json TEXT');
  }
  if (!columns.some((column: any) => column.name === 'interview_qa_json')) {
    await db.exec('ALTER TABLE sessions ADD COLUMN interview_qa_json TEXT');
  }

  await db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      utterances_json TEXT NOT NULL
    );
  `);

  // Auth state lives in SQLite so logouts revoke cookies and failed-login
  // lockouts survive a server restart (and work across server processes).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_id TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_lockouts (
      ip TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      locked_until INTEGER NOT NULL
    );
  `);

  // Progress and History queries filter/sort by these columns. Without them,
  // every stats request degrades into a full table scan as history grows.
  await db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_timestamp ON sessions(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_mode_timestamp ON sessions(mode, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_score ON sessions(score DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_source_mode_timestamp
      ON sessions(evaluation_source, mode, timestamp DESC);
  `);

}
