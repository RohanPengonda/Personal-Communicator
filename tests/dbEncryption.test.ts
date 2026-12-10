import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { SCHEMA_SQL, migratePlaintextToEncrypted } from '../server/db.ts';
import { dataKeyFromPassphrase, deriveSqliteKeyHex } from '../server/dataKey.ts';

test('a plaintext database is migrated into an encrypted database', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cc-db-encryption-'));
  const file = join(directory, 'communication_agent.db');
  t.after(() => rm(directory, { recursive: true, force: true }));

  const plain = new Database(file);
  plain.exec(SCHEMA_SQL);
  plain
    .prepare(
      `INSERT INTO sessions (
        id, timestamp, mode, mode_label, duration_seconds, context_prompt,
        target_audience, transcript, score, utterances_json, metrics_json,
        replays_json, why_coaching_json, attempt_number, previous_attempt_id,
        deltas_json, one_thing_to_practice, media_url, evaluation_source,
        word_timings_json, interview_qa_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'legacy',
      new Date().toISOString(),
      'LIVE_COACH',
      'Live Coach',
      60,
      'test prompt',
      null,
      'secret transcript',
      7,
      '[]',
      '{}',
      '[]',
      '[]',
      1,
      null,
      null,
      'practice',
      null,
      'MOCK',
      null,
      null
    );
  plain.close();

  const plainHeader = (await readFile(file)).subarray(0, 16).toString('latin1');
  assert.equal(plainHeader, 'SQLite format 3\0');

  const keyHex = deriveSqliteKeyHex(dataKeyFromPassphrase('unit-test-key'));
  await migratePlaintextToEncrypted(file, keyHex);

  const encryptedHeader = (await readFile(file)).subarray(0, 16).toString('latin1');
  assert.notEqual(encryptedHeader, 'SQLite format 3\0');
  assert.equal(existsSync(`${file}.plaintext-backup`), false);
  assert.equal(existsSync(`${file}-wal`), false);
  assert.equal(existsSync(`${file}-shm`), false);

  const encrypted = new Database(file);
  encrypted.pragma("cipher = 'sqlcipher'");
  encrypted.pragma(`key = "x'${keyHex}'"`);
  try {
    const row = encrypted.prepare('SELECT id, transcript FROM sessions').get() as {
      id: string;
      transcript: string;
    };
    assert.equal(row.id, 'legacy');
    assert.equal(row.transcript, 'secret transcript');
  } finally {
    encrypted.close();
  }
});
