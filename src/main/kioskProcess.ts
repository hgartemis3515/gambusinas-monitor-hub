import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../shared/logger.js';
import {
  KIOSK_SESSION_FILES,
  cleanProfilePreferences,
  kioskKillCommand,
  kioskProcessListCommand,
  kioskSessionsDir,
  parseKioskProcessTable,
} from './deploySession.js';

const execFileAsync = promisify(execFile);

let deployDepth = 0;

export function enterKioskDeploy(): void {
  deployDepth += 1;
}

export function leaveKioskDeploy(): void {
  deployDepth = Math.max(0, deployDepth - 1);
}

export function isKioskDeployBusy(): boolean {
  return deployDepth > 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPowershell(command: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', command],
    { timeout: 8000, windowsHide: true },
  );
  return String(stdout ?? '');
}

export async function listKioskPids(): Promise<Map<number, number[]>> {
  if (process.platform !== 'win32') return new Map();
  try {
    return parseKioskProcessTable(await runPowershell(kioskProcessListCommand()));
  } catch (err) {
    logger.warn('listKioskPids', { message: (err as Error).message });
    return new Map();
  }
}

export async function killKioskBrowserForMonitor(monitorIndex: number): Promise<void> {
  const n = Number(monitorIndex);
  if (!Number.isInteger(n) || n < 1 || process.platform !== 'win32') return;
  try {
    await runPowershell(kioskKillCommand(n));
  } catch {
    /* best-effort */
  }
}

export async function waitForKioskStopped(
  monitorIndex: number,
  userDataDir: string,
  timeoutMs = 8000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = await listKioskPids();
    const alive = (pids.get(monitorIndex) ?? []).length > 0;
    if (!alive) {
      for (const name of ['SingletonLock', 'SingletonCookie', 'lockfile']) {
        rmSync(join(userDataDir, name), { force: true });
      }
      return true;
    }
    await sleep(400);
  }
  return false;
}

/** Cierre limpio: Chrome no restaura la pestaña anterior (a menudo el login). */
export function sanitizeKioskProfile(userDataDir: string): void {
  try {
    const defaults = join(userDataDir, 'Default');
    mkdirSync(defaults, { recursive: true });
    const prefsPath = join(defaults, 'Preferences');
    let current: Record<string, unknown> = {};
    if (existsSync(prefsPath)) {
      try {
        current = JSON.parse(readFileSync(prefsPath, 'utf8')) as Record<string, unknown>;
      } catch {
        current = {};
      }
    }
    writeFileSync(prefsPath, JSON.stringify(cleanProfilePreferences(current)));
    for (const rel of KIOSK_SESSION_FILES) {
      rmSync(join(userDataDir, rel), { force: true });
    }
    rmSync(join(userDataDir, kioskSessionsDir()), { recursive: true, force: true });
  } catch (err) {
    logger.warn('sanitizeKioskProfile', { message: (err as Error).message });
  }
}
