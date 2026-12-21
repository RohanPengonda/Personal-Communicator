import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const isWindows = process.platform === 'win32';
// Start npm's JavaScript entry point directly. On Windows, invoking `npm` goes
// through a cmd.exe shim; killing that wrapper used to leave the node/vite
// children alive and holding on to the dev ports.
const npmRootResult = spawnSync(isWindows ? 'npm.cmd' : 'npm', ['root', '-g'], {
  encoding: 'utf8',
  shell: isWindows
});
const npmRoot = npmRootResult.stdout?.trim();
if (!npmRoot) {
  throw new Error(`Could not locate the global npm installation. ${npmRootResult.stderr?.trim() ?? ''}`);
}
const npmCli = path.join(npmRoot, 'npm', 'bin', 'npm-cli.js');
const command = process.execPath;
const children = [];

for (const script of ['server', 'dev']) {
  const args = [npmCli, 'run', script];
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: process.env,
    windowsHide: true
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
