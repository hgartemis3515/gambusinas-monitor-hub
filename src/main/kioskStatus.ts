import type { MonitorDeployStatus } from '../shared/types.js';
import { readInbox } from './cocinaBridge.js';
import { classifyKioskView } from './deploySession.js';
import { probeKioskPage } from './chromeZoom.js';
import { isKioskDeployBusy, listKioskPids } from './kioskProcess.js';

let cache: { at: number; rows: MonitorDeployStatus[] } | null = null;

export async function getDeployStatuses(): Promise<MonitorDeployStatus[]> {
  if (isKioskDeployBusy()) return cache?.rows ?? [];
  if (cache && Date.now() - cache.at < 1500) return cache.rows;
  const inbox = await readInbox();
  const slots = inbox?.slots ?? [];
  const pids = await listKioskPids();
  const rows = await Promise.all(
    slots.map(async (slot) => {
      const monitorIndex = Number(slot.monitorIndex);
      const alive = (pids.get(monitorIndex) ?? []).length > 0;
      const probe = alive ? await probeKioskPage(monitorIndex) : null;
      return {
        monitorIndex,
        state: classifyKioskView(alive, probe),
      };
    }),
  );
  cache = { at: Date.now(), rows };
  return rows;
}
