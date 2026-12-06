import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, shell } from 'electron';
import type { LayoutProfile, LayoutSlot, WindowInfo, WindowMode } from '../shared/types.js';
import { listMonitors } from './monitors.js';
import { listWindows } from './windows.js';
import { moveWindowToMonitor } from './windowManager.js';
import { isWin } from './native/win32.js';
import { readInbox, validateSlots } from './cocinaBridge.js';
import { logger } from '../shared/logger.js';
import {
  applyChromeZoomLive,
  debugPortForMonitor,
  getChromeZoom,
  injectAuthAndNavigate,
  probeKioskPage,
} from './chromeZoom.js';
import {
  deployProbeResult,
  inspectAuthBundle,
  launchUrl,
  stripHubAuth,
  pickKioskWindow,
  remoteAllowOriginsArg,
  shouldRetryDeploy,
  slotNeedsAuthInject,
  type DeployProbe,
} from './deploySession.js';
import {
  enterKioskDeploy,
  killKioskBrowserForMonitor,
  leaveKioskDeploy,
  listKioskPids,
  sanitizeKioskProfile,
  waitForKioskStopped,
} from './kioskProcess.js';

function findChromePath(): string | null {
  if (!isWin) return null;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function matchWindow(slots: WindowInfo[], slot: LayoutSlot): WindowInfo | undefined {
  return slots.find((w) => {
    if (slot.match?.process) {
      const proc = w.processName.toLowerCase();
      if (!proc.includes(slot.match.process.toLowerCase())) return false;
    }
    if (slot.match?.titleContains) {
      if (!w.title.toLowerCase().includes(slot.match.titleContains.toLowerCase())) return false;
    }
    return Boolean(slot.match?.process || slot.match?.titleContains);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function placeNewBrowserWindow(
  monitorIndex: number,
  mode: WindowMode,
  pids: Set<number>,
): Promise<boolean> {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    await sleep(400);
    const found = await listKioskPids();
    for (const pid of found.get(monitorIndex) ?? []) pids.add(pid);
    const fresh = listWindows('all').filter((w) => pids.has(w.pid));
    const target = pickKioskWindow(fresh, pids);
    if (target) {
      moveWindowToMonitor(target.hwnd, monitorIndex, mode);
      return true;
    }
  }
  return false;
}

function redactUrl(url: string): string {
  const i = url.indexOf('#hubAuth=');
  return i >= 0 ? `${url.slice(0, i)}#hubAuth=***` : url;
}

function kioskUserDataDir(monitorIndex: number): string {
  return join(app.getPath('userData'), 'chrome-kiosk', `M${monitorIndex}`);
}

function mergeJsonFile(path: string, patch: Record<string, unknown>): void {
  let current: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      current = {};
    }
  }
  writeFileSync(path, JSON.stringify({ ...current, ...patch }));
}

/** Preferencias Chrome: apagar Translate y fijar locale es (perfil kiosk fresco). */
function prepareKioskProfile(userDataDir: string): void {
  try {
    if (existsSync(join(userDataDir, 'lockfile')) || existsSync(join(userDataDir, 'SingletonLock'))) {
      return;
    }
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    mergeJsonFile(join(userDataDir, 'Default', 'Preferences'), {
      translate: { enabled: false },
      translate_blocked_languages: ['en', 'es'],
      intl: { accept_languages: 'es-419,es' },
      browser: {
        check_default_browser: false,
        has_seen_welcome_page: true,
        enable_spellchecking: false,
      },
    });
    mergeJsonFile(join(userDataDir, 'Local State'), {
      intl: { app_locale: 'es', selected_languages: { translate_blocked_languages: ['en', 'es'] } },
    });
  } catch (err) {
    logger.warn('prepareKioskProfile: no se pudieron escribir prefs', {
      message: (err as Error).message,
    });
  }
}

function debugFlags(monitorIndex: number): string[] {
  const port = debugPortForMonitor(monitorIndex);
  return [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    remoteAllowOriginsArg(port),
  ];
}

function buildSpawnArgs(
  slot: LayoutSlot,
  bounds: { x: number; y: number; width: number; height: number },
  kiosk: boolean,
  url: string,
): string[] {
  const quietFlags = [
    '--disable-features=Translate,TranslateUI,LanguageDetection,TFLiteLanguageDetection',
    '--disable-translate',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--disable-infobars',
    '--lang=es-419',
    '--accept-lang=es-419,es',
    ...debugFlags(slot.monitorIndex),
  ];
  const userData = kioskUserDataDir(slot.monitorIndex);
  const pos = [`--window-position=${bounds.x},${bounds.y}`, `--window-size=${bounds.width},${bounds.height}`];
  if (slot.mode === 'fullscreen' && kiosk) {
    return [
      `--user-data-dir=${userData}`,
      '--kiosk',
      '--disable-pinch',
      '--new-window',
      ...quietFlags,
      ...pos,
      url,
    ];
  }
  if (slot.mode === 'fullscreen') {
    return [
      `--user-data-dir=${userData}`,
      '--new-window',
      ...quietFlags,
      '--start-fullscreen',
      ...pos,
      url,
    ];
  }
  return [
    `--user-data-dir=${userData}`,
    '--new-window',
    ...quietFlags,
    ...pos,
    url,
  ];
}

async function confirmSession(monitorIndex: number): Promise<DeployProbe> {
  const deadline = Date.now() + 8000;
  const loginAfter = Date.now() + 3000;
  let last: DeployProbe = 'unknown';
  while (Date.now() < deadline) {
    last = deployProbeResult(await probeKioskPage(monitorIndex));
    if (last === 'ok') return 'ok';
    if (last === 'login' && Date.now() >= loginAfter) return 'login';
    await sleep(300);
  }
  return last;
}

export async function applyLayout(
  profile: LayoutProfile,
  opts?: { kiosk?: boolean; authBundle?: string },
): Promise<{ applied: number; opened: number; errors: string[] }> {
  enterKioskDeploy();
  try {
    const monitors = listMonitors();
    const errors: string[] = [];
    let applied = 0;
    let opened = 0;
    const chromePath = findChromePath();
    const kiosk = opts?.kiosk !== false;
    const auth = inspectAuthBundle(opts?.authBundle);
    if (profile.slots.some((slot) => slotNeedsAuthInject(slot)) && !auth.ok) {
      throw new Error(auth.reason);
    }
    const authJson = auth.ok ? auth.json : null;

    for (const slot of profile.slots) {
      const monitor = monitors.find((m) => m.index === slot.monitorIndex);
      if (!monitor) {
        errors.push(`Monitor ${slot.monitorIndex} no encontrado`);
        continue;
      }
      const windows = listWindows('all');
      const target = matchWindow(windows, slot);
      if (target) {
        try {
          moveWindowToMonitor(target.hwnd, slot.monitorIndex, slot.mode);
          applied++;
          const zoom = await getChromeZoom(slot.monitorIndex);
          void applyChromeZoomLive(slot.monitorIndex, zoom);
        } catch (err) {
          errors.push(`Mover hwnd ${target.hwnd}: ${(err as Error).message}`);
        }
        continue;
      }
      if (!slot.url) {
        errors.push(`Sin ventana para M${slot.monitorIndex} y sin url`);
        continue;
      }
      const inject = slotNeedsAuthInject(slot);
      if (!chromePath) {
        if (inject) {
          errors.push('Chrome/Edge no encontrado');
          continue;
        }
        void shell.openExternal(stripHubAuth(slot.url));
        opened++;
        errors.push('Chrome/Edge no encontrado; abriendo en navegador por defecto');
        continue;
      }
      const zoom = await getChromeZoom(slot.monitorIndex);
      const url = launchUrl(slot.url, zoom);
      let spawned = false;
      let placed = false;
      let probe: DeployProbe = 'unknown';
      for (let attempt = 0; attempt < 2; attempt++) {
        await killKioskBrowserForMonitor(slot.monitorIndex);
        const dir = kioskUserDataDir(slot.monitorIndex);
        const stopped = await waitForKioskStopped(slot.monitorIndex, dir);
        if (!stopped) {
          placed = false;
          probe = 'unknown';
          if (shouldRetryDeploy(attempt, false, 'unknown')) continue;
          errors.push(`M${slot.monitorIndex}: el navegador anterior no cerró a tiempo`);
          break;
        }
        prepareKioskProfile(dir);
        sanitizeKioskProfile(dir);
        const args = buildSpawnArgs(slot, monitor.bounds, kiosk, url);
        const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
        const pids = new Set<number>();
        if (typeof child.pid === 'number') pids.add(child.pid);
        child.unref();
        spawned = true;
        logger.info('applyLayout: abierto navegador', {
          slot: slot.monitorIndex,
          url: redactUrl(url),
          kiosk,
          zoom,
          attempt,
        });
        const placeMode: WindowMode = kiosk && slot.mode === 'fullscreen' ? 'maximized' : slot.mode;
        placed = await placeNewBrowserWindow(slot.monitorIndex, placeMode, pids);
        if (inject && authJson) {
          const injected = await injectAuthAndNavigate(slot.monitorIndex, authJson, url);
          probe = injected ? await confirmSession(slot.monitorIndex) : 'unknown';
        } else {
          probe = placed ? 'ok' : 'unknown';
        }
        const retryProbe = inject ? probe : (placed ? 'ok' : 'unknown');
        if (!shouldRetryDeploy(attempt, placed, retryProbe)) break;
        logger.warn('applyLayout: reintento', {
          slot: slot.monitorIndex,
          attempt,
          placed,
          probe,
        });
      }
      if (spawned) {
        opened++;
        void sleep(1800).then(() => applyChromeZoomLive(slot.monitorIndex, zoom));
      }
      if (spawned && !placed) {
        errors.push(`M${slot.monitorIndex}: ventana abierta pero no se pudo posicionar a tiempo`);
      }
      if (inject && probe === 'login') {
        errors.push(`M${slot.monitorIndex}: la ventana quedó en el login`);
      } else if (inject && probe === 'unknown' && spawned) {
        errors.push(`M${slot.monitorIndex}: no se pudo confirmar la sesión`);
      }
    }
    logger.info('applyLayout: fin', { profile: profile.name, applied, opened, errors: errors.length });
    return { applied, opened, errors };
  } finally {
    leaveKioskDeploy();
  }
}

export async function applyCocinaInbox(
  opts?: { kiosk?: boolean; monitorIndex?: number },
): Promise<{ applied: number; opened: number; errors: string[] }> {
  const data = await readInbox();
  if (!data || !data.slots?.length) {
    throw new Error(
      'No hay layout de Cocina en el inbox. Envía desde la App Cocina ("Enviar al Monitor Hub" o Aplicar).',
    );
  }
  let slots = validateSlots(data.slots) ?? [];
  const only = Number(opts?.monitorIndex);
  const single = Number.isInteger(only) && only >= 1;
  if (single) {
    slots = slots.filter((s) => Number(s.monitorIndex) === only);
    if (!slots.length) {
      throw new Error(`No hay layout para el monitor ${only}. Envíalo desde App Cocina.`);
    }
  }
  const profile: LayoutProfile = {
    id: `cocina-${Date.now()}`,
    name: data.profileName || `Cocina ${new Date().toLocaleString()}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    slots,
  };
  return applyLayout(profile, { kiosk: opts?.kiosk !== false, authBundle: data.authBundle });
}
