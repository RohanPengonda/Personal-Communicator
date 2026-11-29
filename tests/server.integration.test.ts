import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

test('server enforces the CORS allowlist and signed-cookie authentication', async (t) => {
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
      APP_PASSCODE: 'test-pass',
      AUTH_SECRET: 'integration-test-secret',
      CORS_ORIGINS: 'http://localhost:5173',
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
});
