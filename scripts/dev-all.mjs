import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const isWindows = process.platform === 'win32';

// Prefer npm's JS entry point so we can spawn node directly. When that isn't
// discoverable, fall back to the npm command but still kill the full process
// tree on Windows (that was the original orphaned-port bug).
function resolveNpmInvocation() {
  const fromEnv = process.env.npm_execpath?.trim();
  if (fromEnv && existsSync(fromEnv)) {
    if (fromEnv.toLowerCase().endsWith('.js')) {
      return { command: process.execPath, prefixArgs: [fromEnv], shell: false };
    }
    // Some installs expose a shim path; run it directly.
    return { command: fromEnv, prefixArgs: [], shell: isWindows };
  }

  const besideNode = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(besideNode)) {
    return { command: process.execPath, prefixArgs: [besideNode], shell: false };
  }

  // Last resort: works when npm is on PATH. Tree-kill below prevents orphans.
  return { command: isWindows ? 'npm.cmd' : 'npm', prefixArgs: [], shell: isWindows };
}

const npm = resolveNpmInvocation();
const children = [];

for (const script of ['server', 'dev']) {
  const args = [...npm.prefixArgs, 'run', script];
  const child = spawn(npm.command, args, {
    stdio: 'inherit',
    env: process.env,
    windowsHide: true,
    shell: npm.shell
  });
  child.devScript = script;
  children.push(child);
}

let stopping = false;
function stopAll(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    if (isWindows) {
      // /T reaches the descendant node/vite processes too. The PID is the
      // direct child above, so no unrelated npm process is targeted.
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        });
      } catch {
        child.kill('SIGTERM');
      }
    } else if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  if (exitCode !== 0) process.exitCode = exitCode;
}

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));

for (const child of children) {
  child.on('exit', (code) => {
    if (!stopping) {
      stopAll(code ?? 0);
    }
  });
}
