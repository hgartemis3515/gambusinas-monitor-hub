import React from 'react';
import type { HubCocinero, KioskViewState, MonitorInfo, PreviewScale, WindowInfo, WindowMode } from '@shared/types';
import { ChromeZoomSlider } from './ChromeZoomSlider';
import { CocineroSelect } from './CocineroSelect';

interface Props {
  monitor: MonitorInfo;
  windowOnMonitor: WindowInfo | undefined;
  preview?: string;
  previewScale: PreviewScale;
  chromeZoom: number;
  cocineroId?: string;
  cocineroNombre?: string;
  cocineros: HubCocinero[];
  changingCocinero?: boolean;
  deployState?: KioskViewState;
  onSetMode: (hwnd: number, mode: WindowMode) => void;
  onChromeZoom: (zoom: number) => void;
  onChangeCocinero: (cook: HubCocinero) => void;
}

export function MonitorCard({
  monitor,
  windowOnMonitor,
  preview,
  previewScale,
  chromeZoom,
  cocineroId,
  cocineroNombre,
  cocineros,
  changingCocinero,
  deployState,
  onSetMode,
  onChromeZoom,
  onChangeCocinero,
}: Props): React.ReactElement {
  const transmitting = Boolean(windowOnMonitor);
  const src = preview || windowOnMonitor?.thumbnail;
  const cookLabel = cocineroNombre || (cocineroId ? 'Cocinero' : 'Sin cocinero');
  const badge = deployState === 'abierto'
    ? { text: 'Abierto', className: 'open' }
    : deployState === 'login'
      ? { text: 'Login', className: 'login' }
      : deployState === 'sin-senal'
        ? { text: 'Sin señal', className: 'nosignal' }
        : transmitting
          ? { text: 'Transmitiendo', className: 'tx' }
          : { text: 'Libre', className: 'free' };
  return (
    <div
      className={`monitor-card${monitor.isPrimary ? ' primary' : ''}${transmitting ? ' tx-glow' : ''}`}
      data-scale={String(previewScale)}
    >
      <div className="head">
        <span className="idx">M{monitor.index}</span>
        <span className={`badge ${badge.className}`}>{badge.text}</span>
      </div>
      <div className="cocinero-line" title={cookLabel}>
        {changingCocinero ? 'Cambiando cocinero…' : cookLabel}
      </div>
      <div className="meta">
        {monitor.bounds.width}×{monitor.bounds.height} @ ({monitor.bounds.x},{monitor.bounds.y})
        {monitor.isPrimary ? ' · PRIMARIO' : ''}
      </div>
      {monitor.label && <div className="meta">Etiqueta: {monitor.label}</div>}
      <div className="win">
        <div className="card-win">
          {src ? (
            <img className="card-thumb" src={src} alt={`Monitor ${monitor.index}`} />
          ) : (
            <div className="card-thumb-ph">Capturando…</div>
          )}
          {transmitting ? (
            <>
              <div className="card-win-info">
                <div className="title">{windowOnMonitor!.title}</div>
                <div className="sub">[{windowOnMonitor!.processName}] M{windowOnMonitor!.monitorIndex}</div>
              </div>
              <div className="actions">
                <button title="Pantalla completa" onClick={() => onSetMode(windowOnMonitor!.hwnd, 'fullscreen')}>
                  ⛶
                </button>
                <button title="Maximizar" onClick={() => onSetMode(windowOnMonitor!.hwnd, 'maximized')}>
                  ▢
                </button>
                <button title="Restaurar" onClick={() => onSetMode(windowOnMonitor!.hwnd, 'normal')}>
                  ⤢
                </button>
              </div>
            </>
          ) : (
            <span className="muted">— sin ventana asignada —</span>
          )}
        </div>
      </div>
      <ChromeZoomSlider value={chromeZoom} onChange={onChromeZoom} />
      <div className="row" style={{ marginTop: 8 }}>
        <CocineroSelect
          valueId={cocineroId}
          valueNombre={cocineroNombre}
          cocineros={cocineros}
          disabled={changingCocinero}
          onChange={onChangeCocinero}
        />
      </div>
    </div>
  );
}
