import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve project files from this module's location, not process.cwd(), so the
// server reads/writes the same database when launched from a different folder
// (for example by a Windows service or a scheduled task). DATA_DIR still lets
// deployments move mutable state without changing the working directory.
const moduleDir = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(moduleDir, '..');

function resolveDataPath(name: string): string {
  const configured = process.env.DATA_DIR?.trim();
  return path.resolve(configured ? configured : projectRoot, name);
}

export const databasePath = resolveDataPath('communication_agent.db');
export const keyFilePath = resolveDataPath('communication_agent.key');
export const recordingsDir = resolveDataPath('recordings');
export const distDir = path.resolve(projectRoot, 'dist');
