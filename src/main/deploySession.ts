import type { KioskViewState, LayoutSlot } from '../shared/types.js';

export const AUTH_MISSING_MSG =
  'No hay sesión vigente para desplegar. En App Cocina vuelve a pulsar Enviar al Monitor Hub.';

export const AUTH_EXPIRED_MSG =
  'La sesión guardada en el Hub venció. En App Cocina vuelve a pulsar Enviar al Monitor Hub.';

const AUTH_SKEW_MS = 60_000;

export const KIOSK_SESSION_FILES = [
  'Default/Current Session',
  'Default/Current Tabs',
  'Default/Last Session',
  'Default/Last Tabs',
] as const;

export function kioskSessionsDir(): string {
  return 'Default/Sessions';
}

export const KIOSK_PROBE_EXPRESSION = `(() => {
  const loginForm = !!(document.getElementById('username') && document.getElementById('password'));
  let hasAuth = false;
  try {
    const raw = localStorage.getItem('cocinaAuth');
    if (raw) {
      const d = JSON.parse(raw);
      hasAuth = !!(d && d.token && d.usuario);
    }
  } catch (e) {}
  return { loginForm: loginForm, hasAuth: hasAuth };
})()`;

export type AuthInspection =
  | { ok: true; json: string; token: string }
  | { ok: false; reason: string };

export type DeployProbe = 'ok' | 'login' | 'unknown';

export interface KioskProbe {
  loginForm: boolean;
  hasAuth: boolean;
}

export function clampZoom(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 100;
  return Math.min(200, Math.max(50, Math.round(v)));
}

export function cdpAllowOrigin(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Puerto CDP invalido');
  }
  return `http://127.0.0.1:${port}`;
}

export function remoteAllowOriginsArg(port: number): string {
  return `--remote-allow-origins=${cdpAllowOrigin(port)}`;
}

export function cdpOriginFromDebuggerUrl(wsUrl: string): string {
  const u = new URL(wsUrl);
  const port = u.port || (u.protocol === 'wss:' ? '443' : '80');
  return `http://127.0.0.1:${port}`;
}

function jwtExpMs(token: string): number | null {
  const parts = token.split('.');
  const payload = parts[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown };
    const exp = Number(json.exp);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    return exp * 1000;
  } catch {
    return null;
  }
}

export function inspectAuthBundle(raw: string | undefined, now = Date.now()): AuthInspection {
  if (!raw || !raw.trim()) return { ok: false, reason: AUTH_MISSING_MSG };
  try {
    const parsed = JSON.parse(raw) as { token?: unknown; usuario?: unknown };
    const token = typeof parsed.token === 'string' ? parsed.token : '';
    const usuario = parsed.usuario;
    if (!token || !usuario || typeof usuario !== 'object') {
      return { ok: false, reason: AUTH_MISSING_MSG };
    }
    const exp = jwtExpMs(token);
    if (exp == null) return { ok: false, reason: AUTH_MISSING_MSG };
    if (exp <= now + AUTH_SKEW_MS) return { ok: false, reason: AUTH_EXPIRED_MSG };
    return { ok: true, json: raw, token };
  } catch {
    return { ok: false, reason: AUTH_MISSING_MSG };
  }
}

export function stripHubAuth(url: string): string {
  try {
    const u = new URL(url);
    if (!u.hash.includes('hubAuth=')) return url;
    const raw = u.hash.replace(/^#/, '');
    const parts = raw.split('&').filter((p) => p && !p.startsWith('hubAuth='));
    u.hash = parts.join('&');
    return u.toString();
  } catch {
    return url.replace(/#hubAuth=[^#]*/, '');
  }
}

export function setHubZoomParam(url: string, percent: number): string {
  const z = clampZoom(percent);
  try {
    const u = new URL(url);
    u.searchParams.set('hubZoom', String(z));
    return u.toString();
  } catch {
    const stripped = url.replace(/([?&])hubZoom=\d+/g, '').replace(/\?&/, '?').replace(/&&/g, '&');
    const sep = stripped.includes('?') ? '&' : '?';
    return `${stripped}${sep}hubZoom=${z}`;
  }
}

export function launchUrl(url: string, percent: number): string {
  return setHubZoomParam(stripHubAuth(url), percent);
}

export function cocinaAuthBootstrapSource(authJson: string): string {
  return `try{localStorage.setItem('cocinaAuth',${JSON.stringify(authJson)});}catch(e){}`;
}

export function slotWillSpawn(slot: Pick<LayoutSlot, 'url' | 'match'>): boolean {
  if (!slot.url) return false;
  return !(slot.match?.process || slot.match?.titleContains);
}

export function slotNeedsAuthInject(slot: Pick<LayoutSlot, 'url' | 'match' | 'cocineroId'>): boolean {
  if (!slotWillSpawn(slot) || !slot.url) return false;
  if (slot.cocineroId) return true;
  return slot.url.includes('modo=completo-fijo');
}

export function pickKioskWindow<T extends { hwnd: number; pid: number }>(
  windows: T[],
  pids: ReadonlySet<number>,
): T | undefined {
  const hits = windows.filter((w) => pids.has(w.pid));
  return hits[hits.length - 1];
}

export function kioskProcessListCommand(): string {
  const match = String.raw`chrome-kiosk[\\/]M(\d+)(?:[\\/"\s]|$)`;
  return `Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -match 'chrome-kiosk' } | ForEach-Object { if ($_.CommandLine -match '${match}') { '{0}|{1}' -f $_.ProcessId, $Matches[1] } }`;
}

export function kioskKillCommand(monitorIndex: number): string {
  const n = Number(monitorIndex);
  if (!Number.isInteger(n) || n < 1) throw new Error('monitor invalido');
  const match = String.raw`chrome-kiosk[\\/]M${n}(?:[\\/"\s]|$)`;
  return `Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -match '${match}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
}

export function parseKioskProcessTable(stdout: string): Map<number, number[]> {
  const map = new Map<number, number[]>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [pidRaw, monRaw] = trimmed.split(/\t|\|/);
    const pid = Number(pidRaw);
    const mon = Number(monRaw);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(mon) || mon < 1) continue;
    const list = map.get(mon) ?? [];
    list.push(pid);
    map.set(mon, list);
  }
  return map;
}

export function classifyKioskView(alive: boolean, probe: KioskProbe | null): KioskViewState {
  if (!alive) return 'sin-senal';
  if (probe?.loginForm) return 'login';
  return 'abierto';
}

export function deployProbeResult(probe: KioskProbe | null): DeployProbe {
  if (!probe) return 'unknown';
  if (probe.loginForm) return 'login';
  if (probe.hasAuth) return 'ok';
  return 'unknown';
}

export function cleanProfilePreferences(current: Record<string, unknown>): Record<string, unknown> {
  const profile =
    current['profile'] && typeof current['profile'] === 'object'
      ? { ...(current['profile'] as Record<string, unknown>) }
      : {};
  const session =
    current['session'] && typeof current['session'] === 'object'
      ? { ...(current['session'] as Record<string, unknown>) }
      : {};
  return {
    ...current,
    profile: { ...profile, exit_type: 'Normal', exited_cleanly: true },
    session: { ...session, restore_on_startup: 5 },
  };
}

export function shouldRetryDeploy(attempt: number, placed: boolean, probe: DeployProbe): boolean {
  if (attempt >= 1) return false;
  if (!placed) return true;
  return probe !== 'ok';
}

export function startupDeployDecision(input: {
  socketConnected: boolean;
  finishedWaiting: boolean;
  authOk: boolean;
}): 'wait' | 'deploy' | 'skip-no-auth' {
  if (!input.finishedWaiting && !input.socketConnected) return 'wait';
  if (!input.authOk) return 'skip-no-auth';
  return 'deploy';
}
