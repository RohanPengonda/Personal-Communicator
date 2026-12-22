import './env.ts';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'path';
import { createWriteStream, existsSync } from 'fs';
import { mkdir, readdir, rename, rm, stat, unlink } from 'fs/promises';
import { createServer } from 'node:http';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { closeDb, getDb, initDatabase } from './db.ts';
import { distDir, recordingsDir } from './paths.ts';
import { createRateLimiter } from './rateLimit.ts';
import {
  createRecordingEncryptor,
  encryptLegacyRecordings,
  finalizeEncryptedRecording,
  sendRecordingResponse
} from './recordingCrypto.ts';
import {
  evaluateSession,
  generateConversationReply,
  generateInterviewStart,
  generateInterviewTurn
} from './aiService.ts';
import type {
  EvaluationSource,
  ProgressStats,
  SessionDelta,
  TrainingMode
} from '../src/types/index.ts';
import {
  escapeLike,
  isValidId,
  validateConversationPayload,
  validateConversationReplyPayload,
  validateEvaluationPayload,
  validateInterviewStartPayload,
  validateInterviewTurnPayload,
  validateSessionPayload,
  ValidationError
} from './validation.ts';

const app = express();

// Behind a TLS-terminating proxy, X-Forwarded-Proto determines req.secure and
// therefore whether the session cookie is marked Secure. Opt in explicitly:
// TRUST_PROXY=1 (one hop) or a comma-separated list of trusted proxies.
const trustProxy = process.env.TRUST_PROXY?.trim();
if (trustProxy) {
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
}

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';
const retentionDays = Number(process.env.RECORDING_RETENTION_DAYS || 30);
const appPasscode = process.env.APP_PASSCODE || '';

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  return (
    value === 'localhost' ||
    value === '::1' ||
    value === '[::1]' ||
    value === '127.0.0.1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)
  );
}

// A single recording is capped while it streams to disk; it is never buffered
// in memory. Requests that exceed the cap are aborted before the disk fills.
const MAX_RECORDING_BYTES = envInt('RECORDING_MAX_BYTES', 200 * 1024 * 1024);
const AI_RATE_LIMIT_PER_MIN = envInt('RATE_LIMIT_AI_PER_MIN', 30);
const UPLOAD_RATE_LIMIT_PER_HOUR = envInt('RATE_LIMIT_UPLOAD_PER_HOUR', 30);

const aiLimiter = createRateLimiter({
  name: 'ai',
  windowMs: 60 * 1000,
  max: AI_RATE_LIMIT_PER_MIN,
  message: 'Too many AI requests. Wait a moment before trying again.'
});
const uploadLimiter = createRateLimiter({
  name: 'upload',
  windowMs: 60 * 60 * 1000,
  max: UPLOAD_RATE_LIMIT_PER_HOUR,
  message: 'Too many recording uploads. Wait before uploading another recording.'
});

// Production is served from the same origin, so it needs no CORS entries. In
// development the Vite app runs on a separate port and must be allowlisted.
const defaultDevOrigins = 'http://localhost:5173,http://127.0.0.1:5173';
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS || (process.env.NODE_ENV === 'production' ? '' : defaultDevOrigins))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
);

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
  credentials: true
}));

// Baseline hardening for every response. The CSP allows the bundled app to run
// from its own origin, play local/blob media, and call its own API; inline
// styles are required by React style props. Sensitive API and recording
// responses are marked no-store so browsers and shared caches never retain
// transcripts, scores, or video.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  if (req.path.startsWith('/api') || req.path.startsWith('/recordings')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
});

// Optional single-user gate. The browser never stores or sends the raw
// passcode: a successful login sets an HttpOnly, SameSite cookie signed by the
// server and recorded in SQLite, so logout can revoke it. Lockouts also live
// in SQLite, so a restart cannot reset a brute-force lockout.
// <video> and download links send that cookie automatically.
const SESSION_COOKIE = 'cc_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_LOCK_THRESHOLD = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const authSecret = process.env.AUTH_SECRET || createHash('sha256').update(`cc-session:${appPasscode}`).digest('hex');

function readCookies(header?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      cookies[key] = part.slice(index + 1).trim();
    }
  }
  return cookies;
}

function passcodeMatches(supplied: string): boolean {
  const expected = createHash('sha256').update(appPasscode).digest();
  const actual = createHash('sha256').update(supplied).digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function pruneAuthRows() {
  const database = await getDb();
  await database.run('DELETE FROM auth_sessions WHERE expires_at <= ?', [Date.now()]);
  await database.run(
    'DELETE FROM auth_lockouts WHERE locked_until > 0 AND locked_until <= ?',
    [Date.now()]
  );
}

async function createSessionToken(): Promise<string> {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const payload = `v1.${expiresAt}.${randomBytes(12).toString('hex')}`;
  const signature = createHmac('sha256', authSecret).update(payload).digest('base64url');
  const database = await getDb();
  await database.run(
    'INSERT INTO auth_sessions (token_id, expires_at) VALUES (?, ?)',
    [payload.split('.')[2], expiresAt]
  );
  return `${payload}.${signature}`;
}

async function revokeSessionToken(token: string) {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return;
  const database = await getDb();
  await database.run('DELETE FROM auth_sessions WHERE token_id = ?', [parts[2]]);
}

async function isAuthenticated(req: Request): Promise<boolean> {
  if (!appPasscode) return true;
  const token = readCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
  const expected = createHmac('sha256', authSecret)
    .update(`${parts[0]}.${parts[1]}.${parts[2]}`)
    .digest();
  const supplied = Buffer.from(parts[3], 'base64url');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return false;

  // A valid signature alone is not enough: logout must revoke the cookie.
  const database = await getDb();
  const session = await database.get<{ expires_at: number }>(
    'SELECT expires_at FROM auth_sessions WHERE token_id = ?',
    [parts[2]]
  );
  return !!session && Number(session.expires_at) > Date.now();
}

interface LockoutRow { failures: number; locked_until: number }

async function readLockout(ip: string): Promise<{ failures: number; lockedUntil: number }> {
  const database = await getDb();
  const row = await database.get<LockoutRow>(
    'SELECT failures, locked_until FROM auth_lockouts WHERE ip = ?',
    [ip]
  );
  const lockedUntil = Number(row?.locked_until ?? 0);
  const lockExpired = lockedUntil > 0 && lockedUntil <= Date.now();
  // Keep counting failures below the threshold; only reset once a previous
  // lockout has actually expired.
  return {
    failures: lockExpired ? 0 : Number(row?.failures ?? 0),
    lockedUntil: lockExpired ? 0 : lockedUntil
  };
}

async function setLockout(ip: string, failures: number, lockedUntil: number) {
  const database = await getDb();
  await database.run(
    'INSERT OR REPLACE INTO auth_lockouts (ip, failures, locked_until) VALUES (?, ?, ?)',
    [ip, failures, lockedUntil]
  );
}

async function clearLockout(ip: string) {
  const database = await getDb();
  await database.run('DELETE FROM auth_lockouts WHERE ip = ?', [ip]);
}

// Auth runs before body parsing so an unauthenticated client cannot force the
// server to parse a multi-megabyte JSON payload. Login/status/logout stay open;
// the JSON parser is mounted below so login can still read its small body.
app.use(['/api', '/recordings'], async (req, res, next) => {
  try {
    if (!appPasscode || await isAuthenticated(req)) return next();
    if (['/auth-status', '/auth/login', '/auth/logout'].includes(req.path)) return next();
    res.status(401).json({ error: 'Passcode required' });
  } catch (error) {
    next(error);
  }
});

// 2 MB covers long spoken transcripts and full interview Q&A payloads while
// still bounding memory use. Recording uploads are streamed to disk below.
app.use('/api', express.json({ limit: '2mb' }));

app.get('/api/auth-status', async (req, res) => {
  res.json({
    enabled: !!appPasscode,
    authenticated: await isAuthenticated(req)
  });
});

app.post('/api/auth/login', async (req, res) => {
  if (!appPasscode) {
    res.json({ authenticated: true });
    return;
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  try {
    await pruneAuthRows();
    const { failures, lockedUntil } = await readLockout(ip);
    if (lockedUntil > now) {
      res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
      return;
    }

    const supplied = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    if (!passcodeMatches(supplied)) {
      const count = failures + 1;
      const lockedUntil = count >= LOGIN_LOCK_THRESHOLD ? now + LOGIN_LOCK_MS : 0;
      await setLockout(ip, count, lockedUntil);
      res.status(401).json({
        error: lockedUntil
          ? 'Too many failed attempts. Try again later.'
          : 'Incorrect passcode.'
      });
      return;
    }

    await clearLockout(ip);
    res.cookie(SESSION_COOKIE, await createSessionToken(), {
      httpOnly: true,
      sameSite: 'strict',
      secure: req.secure,
      maxAge: SESSION_TTL_MS,
      path: '/'
    });
    res.json({ authenticated: true });
  } catch (error) {
    console.error('Login failed:', error);
    res.status(500).json({ error: 'Could not sign in. Try again.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const token = readCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) await revokeSessionToken(token);
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    path: '/'
  });
  res.json({ authenticated: false });
});

const RECORDING_NAME = /^[a-zA-Z0-9_-]+\.(webm|mp4)$/;

// Recordings are encrypted at rest, so they are served through this route
// instead of express.static (which would send ciphertext to the browser).
app.get('/recordings/:filename', async (req, res) => {
  const filename = String(req.params.filename);
  if (!RECORDING_NAME.test(filename)) {
    res.status(400).json({ error: 'Invalid recording name' });
    return;
  }
  const file = path.join(recordingsDir, filename);
  if (!existsSync(file)) {
    res.status(404).json({ error: 'Recording not found' });
    return;
  }
  try {
    await sendRecordingResponse(req, res, file, { download: false });
  } catch (error) {
    if (!res.headersSent) {
      console.error('Recording playback failed:', error);
      res.status(500).json({ error: 'Could not read the recording.' });
    } else if (!res.destroyed) {
      res.destroy(error as Error);
    }
  }
});
app.use('/recordings', (_req, res) => res.status(404).json({ error: 'Recording not found' }));

function recordingPath(mediaUrl?: string | null): string | null {
  if (!mediaUrl) return null;
  let pathname: string;
  if (/^https?:\/\//i.test(mediaUrl)) {
    try {
      pathname = new URL(mediaUrl).pathname;
    } catch {
      return null;
    }
  } else {
    // New rows store a host-independent /recordings/<name> path.
    pathname = mediaUrl.split('?')[0].split('#')[0];
  }
  const filename = path.basename(pathname);
  return RECORDING_NAME.test(filename) ? path.join(recordingsDir, filename) : null;
}

async function removeRecording(mediaUrl?: string | null) {
  const file = recordingPath(mediaUrl);
  if (!file) return;
  try {
    await unlink(file);
  } catch {
    // Already gone — nothing to clean up.
  }
}

async function cleanupExpiredRecordings() {
  const database = await getDb();
  let removed = 0;

  if (Number.isFinite(retentionDays) && retentionDays > 0) {
    const rows = await database.all(
      'SELECT id, timestamp, media_url FROM sessions WHERE media_url IS NOT NULL'
    );
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

    for (const row of rows) {
      if (new Date(row.timestamp).getTime() < cutoff) {
        await removeRecording(row.media_url);
        await database.run('UPDATE sessions SET media_url = NULL WHERE id = ?', [row.id]);
        removed += 1;
      }
    }
  }

  // Remove orphaned recording files that no session references. This happens
  // when an upload succeeded but the session save failed. Only touch files old
  // enough that they cannot belong to an in-flight upload/save.
  const orphanCutoff = Date.now() - 60 * 60 * 1000;
  const referenced = new Set<string>();
  const rows = await database.all('SELECT media_url FROM sessions WHERE media_url IS NOT NULL');
  for (const row of rows as Array<{ media_url?: string | null }>) {
    const file = recordingPath(row.media_url);
    if (file) referenced.add(path.basename(file).toLowerCase());
  }

  try {
    const entries = await readdir(recordingsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !RECORDING_NAME.test(entry.name)) continue;
      if (referenced.has(entry.name.toLowerCase())) continue;
      const file = path.join(recordingsDir, entry.name);
      const info = await stat(file).catch(() => null);
      if (!info || info.mtimeMs > orphanCutoff) continue;
      await rm(file, { force: true });
      removed += 1;
    }
  } catch {
    // recordings dir may not exist yet
  }

  return removed;
}

function sendAiError(res: Response, error: unknown) {
  if (error instanceof ValidationError) {
    res.status(400).json({ error: error.message });
    return;
  }
  res.status(503).json({
    error: error instanceof Error ? error.message : 'The AI request failed. Try again.'
  });
}

app.post('/api/evaluate', aiLimiter, async (req, res) => {
  try {
    res.json(await evaluateSession(validateEvaluationPayload(req.body)));
  } catch (error) {
    sendAiError(res, error);
  }
});

app.post('/api/conversation-reply', aiLimiter, async (req, res) => {
  try {
    const payload = validateConversationReplyPayload(req.body);
    const reply = await generateConversationReply(payload.transcript, payload.history);
    res.json({ reply });
  } catch (error) {
    sendAiError(res, error);
  }
});

app.post('/api/interview/start', aiLimiter, async (req, res) => {
  try {
    res.json(await generateInterviewStart(validateInterviewStartPayload(req.body)));
  } catch (error) {
    sendAiError(res, error);
  }
});

app.post('/api/interview/turn', aiLimiter, async (req, res) => {
  try {
    res.json(await generateInterviewTurn(validateInterviewTurnPayload(req.body)));
  } catch (error) {
    sendAiError(res, error);
  }
});

app.get('/api/storage', async (_req, res) => {
  try {
    const database = await getDb();
    const rows = await database.all('SELECT media_url FROM sessions WHERE media_url IS NOT NULL');
    const referenced = new Set<string>();
    let bytes = 0;
    let count = 0;

    for (const row of rows) {
      const file = recordingPath(row.media_url);
      if (!file) continue;
      referenced.add(path.basename(file).toLowerCase());
      try {
        const info = await stat(file);
        bytes += info.size;
        count += 1;
      } catch {
        // File missing — the next cleanup pass will clear its reference.
      }
    }

    // Include orphaned files (uploaded but never linked to a saved session) so
    // storage is not undercounted and users can see why disk is used.
    try {
      const entries = await readdir(recordingsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !RECORDING_NAME.test(entry.name)) continue;
        if (referenced.has(entry.name.toLowerCase())) continue;
        const info = await stat(path.join(recordingsDir, entry.name)).catch(() => null);
        if (!info) continue;
        bytes += info.size;
        count += 1;
      }
    } catch {
      // recordings dir may not exist yet
    }

    res.json({ bytes, count, retentionDays });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

const STAT_METRIC_KEYS = ['clarity', 'confidence', 'engagement', 'structure', 'conciseness', 'storytelling'] as const;
const STAT_SOURCES = [
  { key: 'AI', sql: "evaluation_source = 'AI'" },
  { key: 'MOCK', sql: "evaluation_source = 'MOCK'" },
  { key: 'UNKNOWN', sql: "(evaluation_source IS NULL OR evaluation_source NOT IN ('AI', 'MOCK'))" }
] as const;

function normalizeSource(value: unknown): EvaluationSource | undefined {
  return value === 'AI' || value === 'MOCK' ? value : undefined;
}

function parseStoredJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

function parseStoredJsonValue(value: unknown): unknown {
  if (value === null || value === undefined || value === '') return undefined;
  try {
    return JSON.parse(String(value));
  } catch {
    return undefined;
  }
}

function parseStoredArray(value: unknown): unknown[] | null {
  const parsed = parseStoredJsonValue(value);
  return Array.isArray(parsed) ? parsed : null;
}

function parseStoredObject(value: unknown): Record<string, unknown> | null {
  const parsed = parseStoredJsonValue(value);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function readableJsonType(column: string, type: 'array' | 'object'): string {
  // json_type() raises on malformed JSON, so json_valid() guards it. CASE makes
  // the order explicit: a broken row is excluded instead of erroring the query.
  return `(CASE WHEN json_valid(${column}) THEN json_type(${column}) = '${type}' ELSE 0 END)`;
}

// Rows that cannot be mapped are filtered in SQL too, so page totals and the
// displayed items stay consistent (the alternative is an empty short page).
const SESSION_READABLE_SQL = [
  readableJsonType('utterances_json', 'array'),
  readableJsonType('metrics_json', 'object'),
  readableJsonType('replays_json', 'array'),
  readableJsonType('why_coaching_json', 'array'),
  `(deltas_json IS NULL OR ${readableJsonType('deltas_json', 'object')})`,
  `(word_timings_json IS NULL OR ${readableJsonType('word_timings_json', 'array')})`,
  `(interview_qa_json IS NULL OR ${readableJsonType('interview_qa_json', 'array')})`
].join(' AND ');

function sanitizeDeltas(value: unknown): SessionDelta | undefined {
  const parsed = parseStoredJson<Record<string, unknown>>(value, {});
  if (!parsed || typeof parsed !== 'object') return undefined;

  const pick = (key: keyof SessionDelta): number | null => {
    const raw = parsed[key];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  };
  const deltas: SessionDelta = {
    overallChangePct: pick('overallChangePct'),
    hookStrengthChangePct: pick('hookStrengthChangePct'),
    clarityChangePct: pick('clarityChangePct'),
    fillerReductionPct: pick('fillerReductionPct'),
    emotionalDetailChangePct: pick('emotionalDetailChangePct'),
    endingImpactChangePct: pick('endingImpactChangePct')
  };
  return Object.values(deltas).some((entry) => entry !== null) ? deltas : undefined;
}

// Comparison cards display the score change from the LAG baseline below. The
// client's stored deltas may have used a different "last attempt", so recompute
// them from that exact baseline instead of showing two different comparisons.
function deltasFromComparisonBaseline(currentJson: unknown, previousJson: unknown): SessionDelta | undefined {
  const current = parseStoredJson<Record<string, unknown>>(currentJson, {});
  const previous = parseStoredJson<Record<string, unknown>>(previousJson, {});
  if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return undefined;

  const metric = (values: Record<string, unknown>, key: string) => {
    const value = values[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  const pct = (key: string) => {
    const before = metric(previous, key);
    return before > 0 ? Math.round(((metric(current, key) - before) / before) * 100) : null;
  };

  const deltas: SessionDelta = {
    overallChangePct: pct('overall'),
    hookStrengthChangePct: pct('engagement'),
    clarityChangePct: pct('clarity'),
    fillerReductionPct: metric(previous, 'fillerWordsCount') > 0
      ? Math.round(
        ((metric(previous, 'fillerWordsCount') - metric(current, 'fillerWordsCount')) /
          metric(previous, 'fillerWordsCount')) * 100
      )
      : null,
    emotionalDetailChangePct: pct('storytelling'),
    endingImpactChangePct: pct('confidence')
  };
  return Object.values(deltas).some((entry) => entry !== null) ? deltas : undefined;
}

function mapSession(row: any) {
  const utterances = parseStoredArray(row.utterances_json);
  const metrics = parseStoredObject(row.metrics_json);
  const replays = parseStoredArray(row.replays_json);
  const whyCoaching = parseStoredArray(row.why_coaching_json);
  // Required JSON columns must survive parsing and have the right shape. A
  // corrupt row is skipped instead of turning the whole response into a 500.
  if (!utterances || !metrics || !replays || !whyCoaching) return null;

  return {
    id: row.id,
    timestamp: row.timestamp,
    mode: row.mode,
    modeLabel: row.mode_label,
    durationSeconds: row.duration_seconds,
    contextPrompt: row.context_prompt,
    targetAudience: row.target_audience,
    transcript: row.transcript,
    score: row.score,
    utterances,
    metrics,
    replays,
    whyCoaching,
    attemptNumber: row.attempt_number,
    previousAttemptId: row.previous_attempt_id,
    deltas: sanitizeDeltas(row.deltas_json),
    oneThingToPractice: row.one_thing_to_practice,
    mediaUrl: row.media_url || undefined,
    mediaKind: row.media_kind === 'audio' || row.media_kind === 'video' ? row.media_kind : undefined,
    evaluationSource: row.evaluation_source || undefined,
    wordTimings: parseStoredArray(row.word_timings_json) ?? undefined,
    interviewQa: parseStoredArray(row.interview_qa_json) ?? undefined
  };
}

function mapSessions(rows: any[]) {
  return rows
    .map((row) => mapSession(row))
    .filter((session): session is NonNullable<ReturnType<typeof mapSession>> => session !== null);
}

app.get('/api/sessions', async (req, res) => {
  try {
    const database = await getDb();
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 10));
    const mode = typeof req.query.mode === 'string' && req.query.mode !== 'ALL'
      ? req.query.mode : '';
    // Bound the term so a huge query cannot turn the FTS lookup into a large
    // trigram expansion of its own.
    const search = (typeof req.query.search === 'string' ? req.query.search.trim() : '').slice(0, 200);
    const sortBy = ['date', 'score', 'duration'].includes(String(req.query.sortBy))
      ? String(req.query.sortBy) : 'date';
    const scoreMin = Number(req.query.scoreMin);
    const scoreMax = Number(req.query.scoreMax);
    const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom : '';
    const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo : '';

    const clauses: string[] = [];
    const params: any[] = [];
    if (mode) { clauses.push('mode = ?'); params.push(mode); }
    if (search) {
      if (search.length >= 3) {
        // FTS5's trigram tokenizer indexes substrings, so normal searches use
        // the index instead of a leading %...% LIKE full scan. Quoting the
        // whole term keeps FTS operators literal; doubled quotes are safe.
        const phrase = `"${search.replace(/"/g, '""')}"`;
        clauses.push('rowid IN (SELECT rowid FROM sessions_fts WHERE sessions_fts MATCH ?)');
        params.push(phrase);
      } else {
        // Trigram matching needs at least three characters. Very short (and
        // punctuation-only) queries still use the escaped literal fallback.
        const like = `%${escapeLike(search.toLowerCase())}%`;
        clauses.push(`(LOWER(transcript) LIKE ? ESCAPE '\\' OR LOWER(mode_label) LIKE ? ESCAPE '\\' OR LOWER(context_prompt) LIKE ? ESCAPE '\\')`);
        params.push(like, like, like);
      }
    }
    if (Number.isFinite(scoreMin)) { clauses.push('score >= ?'); params.push(scoreMin); }
    if (Number.isFinite(scoreMax)) { clauses.push('score <= ?'); params.push(scoreMax); }
    if (dateFrom) { clauses.push('timestamp >= ?'); params.push(dateFrom); }
    if (dateTo) { clauses.push('timestamp <= ?'); params.push(dateTo); }
    // Exclude corrupt rows from both the count and the page so pagination stays
    // honest; mapSessions() is a second guard against unexpected shapes.
    clauses.push(SESSION_READABLE_SQL);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const order = sortBy === 'score'
      ? 'score DESC, timestamp DESC'
      : sortBy === 'duration'
        ? 'duration_seconds DESC, timestamp DESC'
        : 'timestamp DESC';

    const countRow = await database.get(`SELECT COUNT(*) AS count FROM sessions ${where}`, params);
    const total = Number((countRow as any)?.count ?? 0);
    const rows = await database.all(
      `SELECT * FROM sessions ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    res.json({
      items: mapSessions(rows),
      total,
      page,
      pageSize,
      pageCount: Math.max(1, Math.ceil(total / pageSize))
    });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.get('/api/sessions/latest', async (_req, res) => {
  try {
    const database = await getDb();
    // One row per mode, newest first, without loading the whole history.
    // Corrupt rows are ignored before the row-number step, so a broken newest
    // row does not hide the newest readable session for that mode.
    const rows = await database.all(`
      SELECT * FROM (
        SELECT s.*, ROW_NUMBER() OVER (
          PARTITION BY s.mode ORDER BY s.timestamp DESC, s.rowid DESC
        ) AS rn
        FROM sessions s
        WHERE ${SESSION_READABLE_SQL}
      ) WHERE rn = 1
    `);
    const latest: Record<string, any> = {};
    rows.forEach((row: any) => {
      const session = mapSession(row);
      if (session) latest[row.mode] = session;
    });
    res.json(latest);
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.get('/api/sessions/stats', async (_req, res) => {
  try {
    const database = await getDb();
    const summaryColumns = [
      'COUNT(*) AS total',
      'AVG(score) AS average',
      'MAX(score) AS best',
      ...STAT_SOURCES.filter((source) => source.key !== 'UNKNOWN').flatMap((source) => {
        const prefix = source.key.toLowerCase();
        return [
          `SUM(CASE WHEN ${source.sql} THEN 1 ELSE 0 END) AS ${prefix}_count`,
          `AVG(CASE WHEN ${source.sql} THEN score END) AS ${prefix}_average`,
          `MAX(CASE WHEN ${source.sql} THEN score END) AS ${prefix}_best`
        ];
      }),
      `SUM(CASE WHEN ${STAT_SOURCES[2].sql} THEN 1 ELSE 0 END) AS unlabeled_count`
    ];
    const summaryRow: any = await database.get(
      `SELECT ${summaryColumns.join(', ')} FROM sessions`
    );

    // "Last 7 days" is a rolling window ending now, not ending at the newest
    // saved session. Old archives no longer make the number look current.
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const recentRow: any = await database.get(
      'SELECT COUNT(*) AS count FROM sessions WHERE timestamp >= ?',
      [weekAgo]
    );

    const trendRows = await database.all(`
      SELECT id, timestamp, score, evaluation_source AS source
      FROM sessions ORDER BY timestamp DESC, rowid DESC LIMIT 12
    `);
    const trend = trendRows.reverse().map((row: any) => {
      const source = normalizeSource(row.source);
      return {
        id: row.id,
        timestamp: row.timestamp,
        score: Number(row.score),
        ...(source ? { source } : {})
      };
    });

    // AVG ignores NULL, so a missing/non-numeric metric is excluded from the
    // average instead of being counted as a zero score.
    const metricAverageSql = (key: string, sourceFilter = '') =>
      `AVG(CASE WHEN ${sourceFilter}json_valid(metrics_json) THEN ` +
      `CASE WHEN json_type(metrics_json, '$.${key}') IN ('integer', 'real') ` +
      `THEN CAST(json_extract(metrics_json, '$.${key}') AS REAL) END END)`;
    const averageColumns = [
      ...STAT_METRIC_KEYS.map((key) => `${metricAverageSql(key)} AS all_${key}`),
      ...STAT_METRIC_KEYS.flatMap((key) => STAT_SOURCES.map((source) => {
        const prefix = source.key.toLowerCase();
        return `${metricAverageSql(key, `${source.sql} AND `)} AS ${prefix}_${key}`;
      }))
    ];
    const averageRow: any = await database.get(
      `SELECT ${averageColumns.join(', ')} FROM sessions`
    );
    const averages: Record<string, number> = {};
    const averagesBySource = { AI: {}, MOCK: {} } as Record<EvaluationSource, Record<string, number>>;
    STAT_METRIC_KEYS.forEach((key) => {
      averages[key] = Number(averageRow[`all_${key}`] || 0);
      STAT_SOURCES.forEach((source) => {
        if (source.key === 'UNKNOWN') return;
        averagesBySource[source.key][key] = Number(averageRow[`${source.key.toLowerCase()}_${key}`] || 0);
      });
    });

    // LAG partitions by source as well as mode, so AI feedback is never
    // compared against the local mock evaluator's scores.
    const comparisonRows = await database.all(`
      SELECT id, mode, timestamp, score, previous_score, metrics_json, previous_metrics_json,
             evaluation_source AS source, sort_rowid
      FROM (
        SELECT id, mode, timestamp, score, metrics_json, evaluation_source,
               rowid AS sort_rowid,
               LAG(score) OVER (
                 PARTITION BY mode, COALESCE(evaluation_source, 'UNKNOWN')
                 ORDER BY timestamp ASC, rowid ASC
               ) AS previous_score,
               LAG(metrics_json) OVER (
                 PARTITION BY mode, COALESCE(evaluation_source, 'UNKNOWN')
                 ORDER BY timestamp ASC, rowid ASC
               ) AS previous_metrics_json
        FROM sessions
      )
      WHERE previous_score IS NOT NULL
      ORDER BY timestamp DESC, sort_rowid DESC
      LIMIT 6
    `);
    const comparisons = comparisonRows.map((row: any) => {
      const source = normalizeSource(row.source);
      const score = Number(row.score);
      const previousScore = Number(row.previous_score);
      const deltas = deltasFromComparisonBaseline(row.metrics_json, row.previous_metrics_json);
      return {
        id: row.id,
        mode: row.mode as TrainingMode,
        timestamp: row.timestamp,
        previousScore,
        score,
        changePct: previousScore > 0 ? Math.round(((score - previousScore) / previousScore) * 100) : null,
        ...(source ? { source } : {}),
        ...(deltas ? { deltas } : {})
      };
    });

    const stats: ProgressStats = {
      summary: {
        total: Number(summaryRow.total || 0),
        average: Number(summaryRow.average || 0),
        best: Number(summaryRow.best || 0),
        recent: Number(recentRow.count || 0),
        bySource: {
          AI: {
            count: Number(summaryRow.ai_count || 0),
            average: Number(summaryRow.ai_average || 0),
            best: Number(summaryRow.ai_best || 0)
          },
          MOCK: {
            count: Number(summaryRow.mock_count || 0),
            average: Number(summaryRow.mock_average || 0),
            best: Number(summaryRow.mock_best || 0)
          }
        },
        unlabeled: Number(summaryRow.unlabeled_count || 0)
      },
      trend,
      averages,
      averagesBySource,
      comparisons
    };
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.get('/api/sessions/:id', async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    const database = await getDb();
    const row = await database.get('SELECT * FROM sessions WHERE id = ?', [id]);
    if (!row) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const session = mapSession(row);
    if (!session) {
      res.status(422).json({ error: 'Session data is unreadable.' });
      return;
    }
    res.json(session);
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/sessions', async (req, res) => {
  try {
    const session = validateSessionPayload(req.body);
    const database = await getDb();
    const existing = await database.get('SELECT media_url FROM sessions WHERE id = ?', [session.id]) as { media_url?: string | null } | undefined;
    await database.run(`
      INSERT INTO sessions (
        id, timestamp, mode, mode_label, duration_seconds, context_prompt, target_audience,
        transcript, score, utterances_json, metrics_json, replays_json, why_coaching_json,
        attempt_number, previous_attempt_id, deltas_json, one_thing_to_practice, media_url,
        media_kind, evaluation_source, word_timings_json, interview_qa_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        timestamp = excluded.timestamp,
        mode = excluded.mode,
        mode_label = excluded.mode_label,
        duration_seconds = excluded.duration_seconds,
        context_prompt = excluded.context_prompt,
        target_audience = excluded.target_audience,
        transcript = excluded.transcript,
        score = excluded.score,
        utterances_json = excluded.utterances_json,
        metrics_json = excluded.metrics_json,
        replays_json = excluded.replays_json,
        why_coaching_json = excluded.why_coaching_json,
        attempt_number = excluded.attempt_number,
        previous_attempt_id = excluded.previous_attempt_id,
        deltas_json = excluded.deltas_json,
        one_thing_to_practice = excluded.one_thing_to_practice,
        media_url = excluded.media_url,
        media_kind = excluded.media_kind,
        evaluation_source = excluded.evaluation_source,
        word_timings_json = excluded.word_timings_json,
        interview_qa_json = excluded.interview_qa_json
    `, [
      session.id,
      session.timestamp,
      session.mode,
      session.modeLabel,
      session.durationSeconds,
      session.contextPrompt,
      session.targetAudience || null,
      session.transcript,
      session.score,
      JSON.stringify(session.utterances),
      JSON.stringify(session.metrics),
      JSON.stringify(session.replays),
      JSON.stringify(session.whyCoaching),
      session.attemptNumber || 1,
      session.previousAttemptId || null,
      session.deltas ? JSON.stringify(session.deltas) : null,
      session.oneThingToPractice,
      session.mediaUrl || null,
      session.mediaKind || null,
      session.evaluationSource || null,
      session.wordTimings ? JSON.stringify(session.wordTimings) : null,
      session.interviewQa ? JSON.stringify(session.interviewQa) : null
    ]);
    const oldUrl = existing?.media_url ?? null;
    const newUrl = session.mediaUrl ?? null;
    if (oldUrl && oldUrl !== newUrl) {
      await removeRecording(oldUrl);
    }
    res.json({ success: true, id: session.id });
  } catch (error) {
    if (error instanceof ValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/sessions/delete-bulk', async (req, res) => {
  try {
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const valid = ids.filter((id) => /^[a-zA-Z0-9_-]+$/.test(id));
    if (!valid.length) {
      res.status(400).json({ error: 'No valid session ids' });
      return;
    }
    const database = await getDb();
    for (const id of valid) {
      const row = await database.get('SELECT media_url FROM sessions WHERE id = ?', [id]);
      if (row) await removeRecording((row as any).media_url);
      await database.run('DELETE FROM sessions WHERE id = ?', [id]);
    }
    res.json({ success: true, deleted: valid.length });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.delete('/api/sessions/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }

    const database = await getDb();
    const row = await database.get('SELECT media_url FROM sessions WHERE id = ?', [id]);
    if (row) await removeRecording((row as any).media_url);
    await database.run('DELETE FROM sessions WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/recordings/cleanup', async (_req, res) => {
  try {
    const removed = await cleanupExpiredRecordings();
    res.json({ success: true, removed });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.get('/api/recordings/:id/download', async (req, res) => {
  const id = String(req.params.id);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    res.status(400).json({ error: 'Invalid recording id' });
    return;
  }
  for (const extension of ['webm', 'mp4']) {
    const file = path.join(recordingsDir, `${id}.${extension}`);
    if (!existsSync(file)) continue;
    try {
      await sendRecordingResponse(req, res, file, {
        download: true,
        downloadName: `${id}.${extension}`
      });
    } catch (error) {
      if (!res.headersSent) {
        console.error('Recording download failed:', error);
        res.status(500).json({ error: 'Could not read the recording.' });
      } else if (!res.destroyed) {
        res.destroy(error as Error);
      }
    }
    return;
  }
  res.status(404).json({ error: 'Recording not found' });
});

app.post('/api/recordings/:id', uploadLimiter, async (req, res) => {
  const id = String(req.params.id);
  const contentType = String(req.headers['content-type'] || 'video/webm').toLowerCase();
  const supported =
    /^(video|audio)\//.test(contentType) || contentType.startsWith('application/octet-stream');
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !supported) {
    res.status(400).json({ error: 'Invalid recording payload' });
    return;
  }

  // Reject oversized declared bodies before creating a file. A chunked client
  // that omits Content-Length is still bounded by the streaming size guard.
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RECORDING_BYTES) {
    res.status(413).json({ error: 'Recording is too large.' });
    return;
  }

  const extension = contentType.includes('mp4') ? 'mp4' : 'webm';
  const filename = `${id}.${extension}`;
  const target = path.join(recordingsDir, filename);
  const temp = `${target}.${randomBytes(6).toString('hex')}.part`;

  // Stream straight to a temp file instead of buffering up to 200 MB in RAM.
  // The file is renamed into place only after the whole body is saved.
  let bytes = 0;
  let tooLarge = false;
  const sizeGuard = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > MAX_RECORDING_BYTES) {
        tooLarge = true;
        callback(new Error('RECORDING_TOO_LARGE'));
        return;
      }
      callback(null, chunk);
    }
  });

  try {
    await mkdir(recordingsDir, { recursive: true });
    await pipeline(
      req,
      sizeGuard,
      createRecordingEncryptor(),
      createWriteStream(temp, { flags: 'wx' })
    );
    if (bytes === 0) {
      await unlink(temp).catch(() => {});
      res.status(400).json({ error: 'Recording payload is empty.' });
      return;
    }
    await finalizeEncryptedRecording(temp, bytes);
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    if (tooLarge) {
      if (!res.destroyed) {
        res.setHeader('Connection', 'close');
        res.status(413).json({ error: 'Recording is too large.' });
      }
      return;
    }
    if (!req.destroyed && !res.destroyed) {
      console.error('Recording upload failed:', error);
      res.status(500).json({ error: 'Could not save the recording.' });
    }
    return;
  }

  void cleanupExpiredRecordings().catch((error) => {
    console.warn('Recording cleanup failed:', error);
  });

  res.json({
    success: true,
    url: `/recordings/${filename}`
  });
});

app.get('/api/conversations', async (_req, res) => {
  try {
    const database = await getDb();
    const rows = await database.all(
      'SELECT * FROM conversations ORDER BY updated_at DESC LIMIT 50'
    );
    const conversations = [];
    for (const row of rows as any[]) {
      const utterances = parseStoredArray(row.utterances_json);
      if (!utterances) continue;
      conversations.push({
        id: row.id,
        title: row.title,
        updatedAt: row.updated_at,
        utterances
      });
    }
    res.json(conversations);
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.post('/api/conversations', async (req, res) => {
  try {
    const conversation = validateConversationPayload(req.body);
    const database = await getDb();
    await database.run(`
      INSERT INTO conversations (id, title, updated_at, utterances_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        updated_at = excluded.updated_at,
        utterances_json = excluded.utterances_json
    `, [
      conversation.id,
      conversation.title,
      conversation.updatedAt,
      JSON.stringify(conversation.utterances)
    ]);
    res.json({ success: true, id: conversation.id });
  } catch (error) {
    if (error instanceof ValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: (error as Error).message });
  }
});

app.delete('/api/conversations/:id', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      res.status(400).json({ error: 'Invalid conversation id' });
      return;
    }
    const database = await getDb();
    await database.run('DELETE FROM conversations WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// When a production build exists, serve the whole app from this one server so
// no separate Vite process is needed at runtime.
if (existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
}

app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const candidate = error as { type?: string; status?: number };
  if (candidate?.type === 'entity.too.large' || candidate?.status === 413) {
    res.status(413).json({ error: 'Request body is too large.' });
    return;
  }
  if (error instanceof SyntaxError && 'body' in error) {
    res.status(400).json({ error: 'Invalid JSON body.' });
    return;
  }
  console.error('Unhandled request error:', error);
  res.status(500).json({ error: 'Unexpected server error.' });
});

async function start() {
  const exposed = !isLoopbackHost(HOST);
  if (exposed && !appPasscode) {
    if (process.env.ALLOW_INSECURE_REMOTE !== '1') {
      console.error(
        `Refusing to start: HOST=${HOST} exposes this app beyond localhost without APP_PASSCODE. ` +
          'Set APP_PASSCODE, bind HOST=127.0.0.1, or set ALLOW_INSECURE_REMOTE=1 to override.'
      );
      process.exitCode = 1;
      return;
    }
    console.warn(
      `[security] HOST=${HOST} is reachable from the network with no passcode. ` +
        'Anyone who can reach this port can read History and delete sessions.'
    );
  }
  if (exposed && !trustProxy) {
    console.warn(
      `[security] HOST=${HOST} serves plain HTTP. Passcodes, transcripts, and recordings ` +
        'can be read on the network. Put a TLS proxy in front and set TRUST_PROXY=1.'
    );
  }

  await mkdir(recordingsDir, { recursive: true });
  const encryptedRecordings = await encryptLegacyRecordings(recordingsDir).catch((error) => {
    console.warn('Could not encrypt existing recordings:', error);
    return 0;
  });
  if (encryptedRecordings > 0) {
    console.log(`Encrypted ${encryptedRecordings} existing recording(s) at rest.`);
  }
  await initDatabase();
  const removed = await cleanupExpiredRecordings();
  if (removed > 0) console.log(`Removed ${removed} expired recording(s).`);
  const httpServer = createServer(app);
  httpServer.listen(PORT, HOST, () => {
    const mode = existsSync(path.join(distDir, 'index.html')) ? 'app + API' : 'API only';
    const gate = appPasscode ? ' (passcode required)' : '';
    console.log(`Communication Coach ${mode} listening on http://${HOST}:${PORT}${gate}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down.`);
    const forceExit = setTimeout(() => process.exit(1), 5000);
    forceExit.unref();
    httpServer.close(async (closeError) => {
      try {
        if (closeError) throw closeError;
        await closeDb();
        process.exit(0);
      } catch (error) {
        console.error('Shutdown failed:', error);
        process.exit(1);
      }
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((error) => {
  console.error('Server startup failed:', error);
  process.exitCode = 1;
});
