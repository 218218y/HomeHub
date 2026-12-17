import type { Command, MapData, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts/index.ts';
import { containsExclusion } from './livingKitchenPlan.ts';

// The temporary exclusion zone of a private shortcut, applied to the map for one
// cloud-shortcut run. The zone is added first, the cloud shortcut then cleans on
// the changed map, and the engine removes the zone when the cleaning has ended.

export type ZonePreference = { enabled: boolean; plan?: string };

const preferenceKey = (device: string) => `dreame.nativeZone.${device}`;

export function readZonePreference(device: string, storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): ZonePreference {
  try {
    const value = JSON.parse(storage?.getItem(preferenceKey(device)) ?? 'null');
    if (value && typeof value === 'object' && !Array.isArray(value))
      return { enabled: value.enabled !== false, ...(typeof value.plan === 'string' ? { plan: value.plan } : {}) };
  } catch { /* A damaged note means the default. */ }
  return { enabled: true };
}

export function writeZonePreference(device: string, preference: ZonePreference,
  storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage) {
  try { storage?.setItem(preferenceKey(device), JSON.stringify(preference)); } catch { /* The choice then lasts for this visit only. */ }
}

/** Private shortcuts whose exclusion zone can be added to this map as they were saved. */
export function usableZones(plans: readonly SavedLivingKitchen[] | undefined, map: MapData | undefined): SavedLivingKitchen[] {
  if (!map?.revision) return [];
  return (plans ?? []).filter(entry => entry.format === 2 && (!!entry.baseSignature || entry.calibration.revision === map.revision));
}

/** The zone is already inside a permanent no-go zone: the map needs no change. */
export function zoneCovered(entry: SavedLivingKitchen, map: MapData): boolean {
  const [a, b, c, d] = entry.calibration.tableExclusion;
  const margin = entry.calibration.marginMm;
  return map.noGo.some(rect => containsExclusion(rect, [a - margin, b - margin, c + margin, d + margin]));
}

export function chosenZone(usable: readonly SavedLivingKitchen[], preference: ZonePreference): SavedLivingKitchen | undefined {
  return usable.find(entry => entry.id === preference.plan) ?? usable[0];
}

/** This computer reports that a hold for a shortcut run can be made and released now. */
export function zoneSupported(snapshot: Snapshot, coordinationFresh: boolean): boolean {
  return snapshot.coordinationArmed === true && coordinationFresh && snapshot.mapHoldReady === true &&
    snapshot.mapHoldRelease === true && !snapshot.sharedRun;
}

/** The hold is in place and the engine accepts commands under it. */
export function zoneHeld(snapshot: Snapshot, coordinationFresh: boolean): boolean {
  const run = snapshot.sharedRun;
  return snapshot.coordinationArmed === true && coordinationFresh && run?.mapHold === 'held' &&
    run.nativeHoldControl === true && run.mapHeld === true;
}

export function zoneCommand(map: MapData, shortcut: SavedLivingKitchen): Extract<Command, { kind: 'coordinatedShortcut' }> | undefined {
  if (!map.revision) return;
  return { kind: 'coordinatedShortcut', floor: map.id, revision: map.revision, shortcut, overrides: {},
    mapOnly: true, releaseAfterCleaning: true };
}

/** Polls a condition that depends on state the page receives on its own, up to a limit. */
export function waitFor(condition: () => boolean, limitMs: number, stepMs = 400): Promise<boolean> {
  const end = Date.now() + limitMs;
  return new Promise(resolve => {
    const check = () => {
      if (condition()) resolve(true);
      else if (Date.now() >= end) resolve(false);
      else setTimeout(check, stepMs);
    };
    check();
  });
}
