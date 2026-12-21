import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { dataKeyFromPassphrase, deriveSqliteKeyHex } from '../server/dataKey.ts';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const address = server.address();
  await new Promise<void>((done) => server.close(() => done()));
  return typeof address === 'object' && address ? address.port : 3001;
}

async function waitForServer(base: string, child: ChildProcess, stderr: () => string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited before becoming ready. ${stderr()}`);
    }
    try {
      const response = await fetch(`${base}/api/auth-status`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Server did not start in time. ${stderr()}`);
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((done) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      done();
    }, 2000);
    child.once('exit', () => {
      clearTimeout(timeout);
      done();
    });
  });
}

function sessionFixture(
  id: string,
  timestamp: string,
  score: number,
  evaluationSource: 'AI' | 'MOCK'
) {
  const metrics = {
    overall: score,
    storytelling: score,
    clarity: score,
    engagement: score,
    confidence: score,
    wit: score,
    spontaneity: score,
    conciseness: score,
    structure: score,
    audienceAdaptation: score,
    explanationQuality: score,
    fillerWordsCount: 0,
    speakingPaceWPM: 120,
    responseRelevance: score
  };
  return {
    id,
    timestamp,
    mode: 'LIVE_COACH',
    modeLabel: 'Live Coach',
    durationSeconds: 60,
    contextPrompt: 'test prompt',
    transcript: 'test transcript',
    score,
    utterances: [],
    metrics,
    replays: [],
    whyCoaching: [],
    attemptNumber: 1,
    oneThingToPractice: 'test practice',
    evaluationSource
  };
}

test('server enforces auth/CORS and reports honest progress stats', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'cc-server-test-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const stderrChunks: string[] = [];

  const tsxLoader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href;
  const serverEntry = resolve('server/index.ts');
  const child = spawn(process.execPath, ['--import', tsxLoader, serverEntry], {
    cwd,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: cwd,
      APP_PASSCODE: 'test-pass',
      AUTH_SECRET: 'integration-test-secret',
      DB_ENCRYPTION_KEY: 'integration-db-key',
      CORS_ORIGINS: 'http://localhost:5173',
      RATE_LIMIT_AI_PER_MIN: '30',
      RECORDING_MAX_BYTES: '1024',
      GEMINI_API_KEY: '',
      OPENROUTER_API_KEY: ''
    }
  });
  child.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));

  t.after(async () => {
    await stopChild(child);
    await rm(cwd, { recursive: true, force: true });
  });

  await waitForServer(base, child, () => stderrChunks.join(''));

  const disallowed = await fetch(`${base}/api/auth-status`, {
    headers: { Origin: 'http://evil.example' }
  });
  assert.equal(disallowed.headers.get('access-control-allow-origin'), null);

  const allowed = await fetch(`${base}/api/auth-status`, {
    headers: { Origin: 'http://localhost:5173' }
  });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

  // Security headers are present on API responses, including no-store so
  // transcripts and scores are never cached by browsers or shared proxies.
  assert.equal(allowed.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(allowed.headers.get('x-frame-options'), 'DENY');
  assert.equal(allowed.headers.get('referrer-policy'), 'no-referrer');
  assert.match(allowed.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(allowed.headers.get('cache-control'), 'no-store');

  // Auth runs before JSON parsing: an unauthenticated malformed body is a 401,
  // not a 400 from the parser.
  const unauthenticatedMalformed = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{oops'
  });
  assert.equal(unauthenticatedMalformed.status, 401);

  const locked = await fetch(`${base}/api/sessions`);
  assert.equal(locked.status, 401);

  const wrong = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: 'wrong' })
  });
  assert.equal(wrong.status, 401);

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: 'test-pass' })
  });
  assert.equal(login.status, 200);

  const setCookie = login.headers.get('set-cookie') || '';
  assert.match(setCookie, /^cc_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);

  const cookie = setCookie.split(';')[0];
  const unlocked = await fetch(`${base}/api/sessions`, { headers: { Cookie: cookie } });
  assert.equal(unlocked.status, 200);

  const day = 24 * 60 * 60 * 1000;
  const sessions = [
    sessionFixture('old-ai', new Date(Date.now() - 10 * day).toISOString(), 4, 'AI'),
    sessionFixture('zero-ai', new Date(Date.now() - 6 * day).toISOString(), 0, 'AI'),
    sessionFixture('after-zero-ai', new Date(Date.now() - 5 * day).toISOString(), 5, 'AI'),
    sessionFixture('recent-ai', new Date(Date.now() - 2 * day).toISOString(), 6, 'AI'),
    {
      ...sessionFixture('recent-mock', new Date(Date.now() - 1 * day).toISOString(), 10, 'MOCK'),
      mediaUrl: '/recordings/recent-mock.webm',
      mediaKind: 'audio'
    }
  ];
  for (const session of sessions) {
    const saved = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(session)
    });
    assert.equal(saved.status, 200);
  }

  const statsResponse = await fetch(`${base}/api/sessions/stats`, { headers: { Cookie: cookie } });
  assert.equal(statsResponse.status, 200);
  const stats = await statsResponse.json();

  assert.equal(stats.summary.total, 5);
  assert.equal(stats.summary.recent, 4);
  assert.equal(stats.summary.bySource.AI.count, 4);
  assert.equal(stats.summary.bySource.MOCK.count, 1);
  assert.ok(stats.averagesBySource.AI.clarity > 0);
  assert.ok(stats.averagesBySource.MOCK.clarity > 0);

  // AI and mock scores are never paired with each other.
  assert.equal(stats.comparisons.length, 3);
  assert.equal(stats.comparisons[0].id, 'recent-ai');
  assert.equal(stats.comparisons[0].source, 'AI');
  assert.equal(stats.comparisons[0].changePct, 20);
  assert.equal(stats.comparisons[1].id, 'after-zero-ai');
  assert.equal(stats.comparisons[1].changePct, null);
  assert.equal(stats.comparisons[2].id, 'zero-ai');
  assert.equal(stats.comparisons[2].changePct, -100);

  const latestResponse = await fetch(`${base}/api/sessions/latest`, { headers: { Cookie: cookie } });
  assert.equal(latestResponse.status, 200);
  const latest = await latestResponse.json();
  assert.equal(latest.LIVE_COACH.id, 'recent-mock');

  const invalidSession = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ id: 'bad id', timestamp: 'not-a-date', mode: 'NOPE' })
  });
  assert.equal(invalidSession.status, 400);

  // Audio-only sessions must round-trip their kind so history does not label
  // them as video; an unknown kind is rejected instead of being stored.
  const audioDetail = await fetch(`${base}/api/sessions/recent-mock`, { headers: { Cookie: cookie } });
  assert.equal(audioDetail.status, 200);
  const audioSession = await audioDetail.json();
  assert.equal(audioSession.mediaKind, 'audio');

  const invalidMediaKind = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ ...sessionFixture('bad-media-kind', new Date().toISOString(), 5, 'MOCK'), mediaKind: 'hologram' })
  });
  assert.equal(invalidMediaKind.status, 400);

  const malformedJson = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: '{oops'
  });
  assert.equal(malformedJson.status, 400);

  const invalidConversation = await fetch(`${base}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ id: 'bad id', title: '', updatedAt: 'bad', utterances: 'nope' })
  });
  assert.equal(invalidConversation.status, 400);

  const invalidEvaluate = await fetch(`${base}/api/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ mode: 'NOPE', transcript: 'hello', contextPrompt: 'x', durationSeconds: 5 })
  });
  assert.equal(invalidEvaluate.status, 400);

  const invalidEvaluateBaseline = await fetch(`${base}/api/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      mode: 'LIVE_COACH',
      contextPrompt: 'x',
      transcript: 'hello',
      durationSeconds: 5,
      previousAttemptSession: { metrics: { clarity: 'high' } }
    })
  });
  assert.equal(invalidEvaluateBaseline.status, 400);

  const liveEvaluation = await fetch(`${base}/api/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      mode: 'LIVE_COACH',
      contextPrompt: 'x',
      transcript: 'hello there, this is a practice answer',
      durationSeconds: 30
    })
  });
  assert.equal(liveEvaluation.status, 200);
  assert.equal((await liveEvaluation.json()).source, 'MOCK');
  // Expensive AI routes advertise and enforce a per-client limit.
  assert.equal(liveEvaluation.headers.get('ratelimit-limit'), '30');

  // Without a provider, an interview must fail instead of silently returning a
  // heuristic score that ignores the candidate's answers.
  const interviewEvaluation = await fetch(`${base}/api/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      mode: 'INTERVIEW',
      contextPrompt: 'Role: Engineer',
      transcript: 'Question 1: Tell me about yourself.\nAnswer: I build reliable services.',
      durationSeconds: 60
    })
  });
  assert.equal(interviewEvaluation.status, 503);
  assert.match((await interviewEvaluation.json()).error, /requires an AI provider/i);

  const invalidReply = await fetch(`${base}/api/conversation-reply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ transcript: 12, history: 'nope' })
  });
  assert.equal(invalidReply.status, 400);

  const invalidStart = await fetch(`${base}/api/interview/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ role: 'Engineer', customQuestions: 'not-a-list' })
  });
  assert.equal(invalidStart.status, 400);

  const invalidTurn = await fetch(`${base}/api/interview/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      role: 'Engineer',
      question: 'Tell me about yourself',
      answer: '',
      history: [],
      customQuestions: [],
      askedQuestions: [],
      isFollowUp: 'yes'
    })
  });
  assert.equal(invalidTurn.status, 400);

  const turnWithoutProvider = await fetch(`${base}/api/interview/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      role: 'Engineer',
      question: 'Tell me about yourself',
      answer: 'I build reliable services.',
      history: [{ speaker: 'AI', text: 'Tell me about yourself' }],
      customQuestions: ['Why this role?'],
      askedQuestions: ['Tell me about yourself'],
      isFollowUp: false
    })
  });
  assert.equal(turnWithoutProvider.status, 503);

  const invalidDelete = await fetch(`${base}/api/conversations/bad%25id`, {
    method: 'DELETE',
    headers: { Cookie: cookie }
  });
  assert.equal(invalidDelete.status, 400);

  const extraSessions = [
    {
      ...sessionFixture('wildcard-session', new Date().toISOString(), 7, 'MOCK'),
      transcript: '100% complete_week'
    },
    {
      ...sessionFixture('large-session', new Date().toISOString(), 7, 'MOCK'),
      transcript: 'x'.repeat(150_000)
    }
  ];
  for (const session of extraSessions) {
    const saved = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(session)
    });
    assert.equal(saved.status, 200);
  }

  for (const term of ['%25', '_']) {
    const searchResponse = await fetch(`${base}/api/sessions?search=${term}`, {
      headers: { Cookie: cookie }
    });
    assert.equal(searchResponse.status, 200);
    const searchResult = await searchResponse.json();
    assert.equal(searchResult.total, 1);
    assert.equal(searchResult.items[0].id, 'wildcard-session');
  }

  // Longer terms use the trigram index; a literal phrase with punctuation and
  // an underscore must still find the same row without a full LIKE scan.
  const indexedSearch = await fetch(`${base}/api/sessions?search=complete_week`, {
    headers: { Cookie: cookie }
  });
  assert.equal(indexedSearch.status, 200);
  const indexedResult = await indexedSearch.json();
  assert.equal(indexedResult.total, 1);
  assert.equal(indexedResult.items[0].id, 'wildcard-session');

  // A corrupt JSON column used to make the whole history request throw 500.
  // Broken rows are now excluded before pagination, and a direct read reports
  // only that row as unreadable.
  const dbKey = deriveSqliteKeyHex(dataKeyFromPassphrase('integration-db-key'));
  const rawDb = new Database(join(cwd, 'communication_agent.db'));
  rawDb.pragma("cipher = 'sqlcipher'");
  rawDb.pragma(`key = "x'${dbKey}'"`);
  try {
    rawDb.prepare("UPDATE sessions SET replays_json = '{broken' WHERE id = 'old-ai'").run();
    rawDb.prepare("UPDATE sessions SET metrics_json = '[]' WHERE id = 'after-zero-ai'").run();
  } finally {
    rawDb.close();
  }

  const readableList = await fetch(`${base}/api/sessions?pageSize=100`, {
    headers: { Cookie: cookie }
  });
  assert.equal(readableList.status, 200);
  const readablePage = await readableList.json();
  assert.equal(readablePage.total, 5);
  assert.equal(readablePage.items.length, 5);
  assert.equal(readablePage.items.some((item: any) => item.id === 'old-ai'), false);
  assert.equal(readablePage.items.some((item: any) => item.id === 'after-zero-ai'), false);

  const latestWithCorruption = await fetch(`${base}/api/sessions/latest`, {
    headers: { Cookie: cookie }
  });
  assert.equal(latestWithCorruption.status, 200);
  assert.ok((await latestWithCorruption.json()).LIVE_COACH);

  const statsWithCorruption = await fetch(`${base}/api/sessions/stats`, {
    headers: { Cookie: cookie }
  });
  assert.equal(statsWithCorruption.status, 200);
  const corruptStats = await statsWithCorruption.json();
  // The malformed metrics row is skipped, not averaged in as another zero
  // clarity score. AI clarity is (4 + 0 + 6) / 3; the invalid row contributes
  // nothing instead of forcing the average down to (4 + 0 + 0 + 6) / 4.
  assert.ok(Math.abs(corruptStats.averagesBySource.AI.clarity - (10 / 3)) < 0.001);
  assert.equal(corruptStats.averagesBySource.MOCK.clarity, 8);

  const corruptDetail = await fetch(`${base}/api/sessions/old-ai`, {
    headers: { Cookie: cookie }
  });
  assert.equal(corruptDetail.status, 422);

  // Recordings stream to a temp file and are only renamed into place on
  // success. Oversized and invalid uploads never leave a partial file behind.
  const smallRecording = new Uint8Array(256).fill(7);
  const uploaded = await fetch(`${base}/api/recordings/test-recording`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/webm', Cookie: cookie },
    body: smallRecording
  });
  assert.equal(uploaded.status, 200);
  const uploadedBody = await uploaded.json();
  // Host-independent URL: a spoofed Host or a proxy/port change cannot poison
  // the stored path or break playback later.
  assert.equal(uploadedBody.url, '/recordings/test-recording.webm');

  const played = await fetch(`${base}/recordings/test-recording.webm`, {
    headers: { Cookie: cookie }
  });
  assert.equal(played.status, 200);
  assert.equal(played.headers.get('cache-control'), 'no-store');
  assert.equal((await played.arrayBuffer()).byteLength, smallRecording.byteLength);

  // Range playback is served from the encrypted file without loading it whole.
  const ranged = await fetch(`${base}/recordings/test-recording.webm`, {
    headers: { Cookie: cookie, Range: 'bytes=10-29' }
  });
  assert.equal(ranged.status, 206);
  assert.equal(
    ranged.headers.get('content-range'),
    `bytes 10-29/${smallRecording.byteLength}`
  );
  assert.deepEqual(
    new Uint8Array(await ranged.arrayBuffer()),
    smallRecording.slice(10, 30)
  );

  const downloaded = await fetch(`${base}/api/recordings/test-recording/download`, {
    headers: { Cookie: cookie }
  });
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-disposition') || '', /attachment/i);
  assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), smallRecording);

  // The database and recording are ciphertext on disk.
  const dbHeader = (await readFile(join(cwd, 'communication_agent.db'))).subarray(0, 16).toString('latin1');
  assert.notEqual(dbHeader, 'SQLite format 3\0');
  const storedRecording = await readFile(join(cwd, 'recordings', 'test-recording.webm'));
  assert.equal(storedRecording.subarray(0, 5).toString('ascii'), 'PAIC1');
  assert.notDeepEqual(new Uint8Array(storedRecording), smallRecording);

  // A recording written directly to disk in the old plaintext format is still
  // served correctly during the transition.
  await mkdir(join(cwd, 'recordings'), { recursive: true });
  await writeFile(join(cwd, 'recordings', 'legacy.webm'), smallRecording);
  const legacy = await fetch(`${base}/recordings/legacy.webm`, {
    headers: { Cookie: cookie }
  });
  assert.equal(legacy.status, 200);
  assert.deepEqual(new Uint8Array(await legacy.arrayBuffer()), smallRecording);

  const oversized = await fetch(`${base}/api/recordings/too-large`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/webm', Cookie: cookie },
    body: new Uint8Array(2048)
  });
  assert.equal(oversized.status, 413);

  const wrongType = await fetch(`${base}/api/recordings/wrong-type`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Cookie: cookie },
    body: 'not a recording'
  });
  assert.equal(wrongType.status, 400);

  const emptyRecording = await fetch(`${base}/api/recordings/empty-recording`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/webm', Cookie: cookie },
    body: new Uint8Array(0)
  });
  assert.equal(emptyRecording.status, 400);

  // Comparison deltas are recomputed from the exact LAG baseline shown beside
  // the score change, not from a client-stored "last attempt" that may differ.
  const baselineMetrics = {
    ...sessionFixture('baseline-delta', new Date().toISOString(), 4, 'AI').metrics,
    overall: 4, clarity: 4, engagement: 4, storytelling: 4, confidence: 4,
    fillerWordsCount: 2
  };
  const currentMetrics = {
    ...baselineMetrics,
    overall: 8, clarity: 8, engagement: 8, storytelling: 8, confidence: 8,
    fillerWordsCount: 1
  };
  const deltaSessions = [
    {
      ...sessionFixture('baseline-delta', new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(), 4, 'AI'),
      metrics: baselineMetrics
    },
    {
      ...sessionFixture('current-delta', new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(), 8, 'AI'),
      metrics: currentMetrics,
      previousAttemptId: 'recent-mock',
      deltas: {
        overallChangePct: 999,
        hookStrengthChangePct: 999,
        clarityChangePct: 999,
        fillerReductionPct: 999,
        emotionalDetailChangePct: 999,
        endingImpactChangePct: 999
      }
    }
  ];
  for (const session of deltaSessions) {
    const saved = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(session)
    });
    assert.equal(saved.status, 200);
  }
  const deltaStats = await (await fetch(`${base}/api/sessions/stats`, {
    headers: { Cookie: cookie }
  })).json();
  const deltaComparison = deltaStats.comparisons.find((item: any) => item.id === 'current-delta');
  assert.ok(deltaComparison);
  assert.equal(deltaComparison.changePct, 100);
  assert.equal(deltaComparison.deltas.overallChangePct, 100);
  assert.equal(deltaComparison.deltas.clarityChangePct, 100);
  assert.equal(deltaComparison.deltas.fillerReductionPct, 50);

  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookie }
  });
  assert.equal(logout.status, 200);

  // Logout revokes the token server-side, so a stolen/replayed cookie fails
  // even though the client still sends it.
  const revoked = await fetch(`${base}/api/sessions`, { headers: { Cookie: cookie } });
  assert.equal(revoked.status, 401);
});

test('server refuses a network-exposed bind without a passcode', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'cc-server-expose-test-'));
  const port = await freePort();
  const stderrChunks: string[] = [];

  const tsxLoader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href;
  const serverEntry = resolve('server/index.ts');
  const child = spawn(process.execPath, ['--import', tsxLoader, serverEntry], {
    cwd,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '0.0.0.0',
      DATA_DIR: cwd,
      APP_PASSCODE: '',
      ALLOW_INSECURE_REMOTE: '',
      AUTH_SECRET: 'integration-test-secret',
      GEMINI_API_KEY: '',
      OPENROUTER_API_KEY: ''
    }
  });
  child.stderr.on('data', (chunk) => stderrChunks.push(String(chunk)));

  t.after(async () => {
    await stopChild(child);
    await rm(cwd, { recursive: true, force: true });
  });

  const exitCode = await new Promise<number | null>((done) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, 5000);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      done(code);
    });
  });

  assert.equal(exitCode, 1);
  assert.match(stderrChunks.join(''), /Refusing to start/);
});
