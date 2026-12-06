import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUTH_EXPIRED_MSG,
  AUTH_MISSING_MSG,
  KIOSK_PROBE_EXPRESSION,
  KIOSK_SESSION_FILES,
  cdpAllowOrigin,
  cdpOriginFromDebuggerUrl,
  classifyKioskView,
  cleanProfilePreferences,
  cocinaAuthBootstrapSource,
  deployProbeResult,
  inspectAuthBundle,
  kioskSessionsDir,
  launchUrl,
  kioskKillCommand,
  kioskProcessListCommand,
  parseKioskProcessTable,
  pickKioskWindow,
  remoteAllowOriginsArg,
  shouldRetryDeploy,
  slotNeedsAuthInject,
  startupDeployDecision,
} from './deploySession.js';

function jwt(expSec: number | null): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = expSec == null ? { sub: '1' } : { sub: '1', exp: expSec };
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${header}.${payload}.x`;
}

function bundle(expSec: number | null, extra?: Record<string, unknown>): string {
  return JSON.stringify({
    token: jwt(expSec),
    usuario: { id: 'u1', name: 'Ana', username: 'ana', rol: 'admin' },
    ...extra,
  });
}

test('launchUrl quita el hash hubAuth y no deja el token en la URL', () => {
  const secret = 'TOKEN-SECRETO';
  const raw = `http://192.168.50.155:3001/?monitor=1&cocineroId=abc&modo=completo-fijo#hubAuth=${secret}`;
  const out = launchUrl(raw, 100);
  const u = new URL(out);
  assert.equal(u.searchParams.get('hubZoom'), '100');
  assert.equal(u.searchParams.get('monitor'), '1');
  assert.equal(u.searchParams.get('cocineroId'), 'abc');
  assert.equal(u.searchParams.get('modo'), 'completo-fijo');
  assert.equal(u.hash, '');
  assert.equal(out.includes(secret), false);
  assert.equal(out.includes('hubAuth'), false);
});

test('launchUrl conserva un hash que no es la sesión y recorta el zoom', () => {
  const out = launchUrl('http://127.0.0.1:3001/cocina#tablero', 1000);
  const u = new URL(out);
  assert.equal(u.hash, '#tablero');
  assert.equal(u.searchParams.get('hubZoom'), '200');
});

test('inspectAuthBundle rechaza token vencido, ausente o sin exp', () => {
  const now = Date.parse('2026-12-06T15:00:00.000Z');
  const missing = inspectAuthBundle(undefined, now);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, AUTH_MISSING_MSG);
  const expired = inspectAuthBundle(bundle(Math.floor(now / 1000) - 10), now);
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, AUTH_EXPIRED_MSG);
  const soon = inspectAuthBundle(bundle(Math.floor(now / 1000) + 30), now);
  assert.equal(soon.ok, false);
  const noExp = inspectAuthBundle(bundle(null), now);
  assert.equal(noExp.ok, false);
  if (!noExp.ok) assert.equal(noExp.reason, AUTH_MISSING_MSG);
});

test('inspectAuthBundle acepta un JWT vigente', () => {
  const now = Date.parse('2026-12-06T15:00:00.000Z');
  const raw = bundle(Math.floor(now / 1000) + 3600);
  const auth = inspectAuthBundle(raw, now);
  assert.equal(auth.ok, true);
  if (auth.ok) {
    assert.equal(JSON.parse(auth.json).usuario.name, 'Ana');
    assert.equal(auth.json.includes('hubAuth'), false);
  }
});

test('el script de arranque escribe cocinaAuth sin meter el valor en crudo', () => {
  const src = cocinaAuthBootstrapSource('say "hi"');
  assert.equal(src, 'try{localStorage.setItem(\'cocinaAuth\',"say \\"hi\\"");}catch(e){}');
  assert.match(KIOSK_PROBE_EXPRESSION, /getElementById\('username'\)/);
  assert.match(KIOSK_PROBE_EXPRESSION, /getElementById\('password'\)/);
});

test('pickKioskWindow solo elige hwnd del PID lanzado', () => {
  const windows = [
    { hwnd: 1, pid: 10 },
    { hwnd: 2, pid: 99 },
    { hwnd: 3, pid: 10 },
  ];
  assert.equal(pickKioskWindow(windows, new Set([10]))?.hwnd, 3);
  assert.equal(pickKioskWindow(windows, new Set([5])), undefined);
});

test('los comandos de proceso no usan comodín y no confunden M3 con M30', () => {
  const list = kioskProcessListCommand();
  assert.equal(list.includes('{0}|{1}'), true);
  assert.equal(list.includes('$Matches[1]'), true);
  assert.equal(list.includes('*'), false);
  assert.equal(kioskKillCommand(3).includes(String.raw`M3(?:[\\/"\s]|$)`), true);
  assert.equal(kioskKillCommand(3).includes('M30'), false);
  assert.equal(kioskKillCommand(30).includes(String.raw`M30(?:[\\/"\s]|$)`), true);
});

test('parseKioskProcessTable agrupa PIDs por monitor', () => {
  const map = parseKioskProcessTable('100\t1\n101|1\n202\t3\n\nbad\n');
  assert.deepEqual(map.get(1), [100, 101]);
  assert.deepEqual(map.get(3), [202]);
  assert.equal(map.has(2), false);
});

test('classifyKioskView distingue abierto, login y sin señal', () => {
  assert.equal(classifyKioskView(false, { loginForm: true, hasAuth: false }), 'sin-senal');
  assert.equal(classifyKioskView(true, null), 'abierto');
  assert.equal(classifyKioskView(true, { loginForm: true, hasAuth: true }), 'login');
  assert.equal(classifyKioskView(true, { loginForm: false, hasAuth: true }), 'abierto');
});

test('deployProbeResult no da por buena una pantalla de login', () => {
  assert.equal(deployProbeResult(null), 'unknown');
  assert.equal(deployProbeResult({ loginForm: true, hasAuth: true }), 'login');
  assert.equal(deployProbeResult({ loginForm: false, hasAuth: true }), 'ok');
  assert.equal(deployProbeResult({ loginForm: false, hasAuth: false }), 'unknown');
});

test('cleanProfilePreferences marca cierre limpio sin borrar otras prefs', () => {
  const next = cleanProfilePreferences({
    translate: { enabled: false },
    profile: { exit_type: 'Crashed', exited_cleanly: false, name: 'K' },
    session: { restore_on_startup: 1, extra: 1 },
  });
  const profile = next['profile'] as { exit_type: string; exited_cleanly: boolean; name: string };
  const session = next['session'] as { restore_on_startup: number; extra: number };
  assert.equal(profile.exit_type, 'Normal');
  assert.equal(profile.exited_cleanly, true);
  assert.equal(profile.name, 'K');
  assert.equal(session.restore_on_startup, 5);
  assert.equal(session.extra, 1);
  assert.deepEqual(next['translate'], { enabled: false });
  assert.ok(KIOSK_SESSION_FILES.includes('Default/Current Session'));
  assert.ok(KIOSK_SESSION_FILES.includes('Default/Last Tabs'));
  assert.equal(kioskSessionsDir(), 'Default/Sessions');
});

test('shouldRetryDeploy reintenta una vez si no posiciona o sigue en login', () => {
  assert.equal(shouldRetryDeploy(0, false, 'ok'), true);
  assert.equal(shouldRetryDeploy(0, true, 'login'), true);
  assert.equal(shouldRetryDeploy(0, true, 'unknown'), true);
  assert.equal(shouldRetryDeploy(0, true, 'ok'), false);
  assert.equal(shouldRetryDeploy(1, false, 'login'), false);
});

test('startupDeployDecision espera al socket y no despliega con token vencido', () => {
  assert.equal(startupDeployDecision({ socketConnected: false, finishedWaiting: false, authOk: true }), 'wait');
  assert.equal(startupDeployDecision({ socketConnected: false, finishedWaiting: false, authOk: false }), 'wait');
  assert.equal(startupDeployDecision({ socketConnected: false, finishedWaiting: true, authOk: true }), 'deploy');
  assert.equal(startupDeployDecision({ socketConnected: true, finishedWaiting: true, authOk: false }), 'skip-no-auth');
  assert.equal(startupDeployDecision({ socketConnected: true, finishedWaiting: false, authOk: true }), 'deploy');
});

test('el origen CDP es local y no es un comodín', () => {
  assert.equal(cdpAllowOrigin(9331), 'http://127.0.0.1:9331');
  assert.equal(remoteAllowOriginsArg(9331), '--remote-allow-origins=http://127.0.0.1:9331');
  assert.equal(remoteAllowOriginsArg(9331).includes('*'), false);
  assert.equal(
    cdpOriginFromDebuggerUrl('ws://127.0.0.1:9331/devtools/page/ABC'),
    'http://127.0.0.1:9331',
  );
});

test('un slot de cocina pide sesión; uno que solo mueve ventana, no', () => {
  assert.equal(slotNeedsAuthInject({ url: 'http://x/?modo=completo-fijo', cocineroId: '1' }), true);
  assert.equal(slotNeedsAuthInject({ url: 'http://x/?monitor=2&modo=completo-fijo' }), true);
  assert.equal(slotNeedsAuthInject({ url: 'http://x/?modo=completo-fijo', match: { process: 'chrome' } }), false);
  assert.equal(slotNeedsAuthInject({ match: { titleContains: 'Cocina' } }), false);
  assert.equal(slotNeedsAuthInject({ url: 'http://example.com/' }), false);
});
