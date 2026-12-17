import type { Bounds, Command, MapData, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts/index.ts';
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

/**
 * Private shortcuts whose exclusion zone may be offered for this map. This is the same test
 * the private shortcuts screen applies; it is not proof that the geometry still fits. The
 * engine re-checks the saved map signature when it applies the zone and refuses otherwise.
 */
export function usableZones(plans: readonly SavedLivingKitchen[] | undefined, map: MapData | undefined): SavedLivingKitchen[] {
  if (!map?.revision) return [];
  return (plans ?? []).filter(entry => entry.format === 2 && (!!entry.baseSignature || entry.calibration.revision === map.revision) &&
    entry.calibration.roomIds.every(id => map.rooms.some(room => room.id === id)));
}

/** The zone is already inside a permanent no-go zone: the map needs no change. */
export function zoneBounds(entry: SavedLivingKitchen): Bounds {
  const [a, b, c, d] = entry.calibration.tableExclusion;
  const margin = entry.calibration.marginMm;
  return [a - margin, b - margin, c + margin, d + margin];
}

export function zoneCovered(entry: SavedLivingKitchen, map: MapData): boolean {
  return map.noGo.some(rect => containsExclusion(rect, zoneBounds(entry)));
}

/**
 * The remembered zone. A remembered zone that no longer exists is never replaced by another
 * one without the person choosing; only a person who never chose gets the first.
 */
export function chosenZone(usable: readonly SavedLivingKitchen[], preference: ZonePreference): SavedLivingKitchen | undefined {
  return preference.plan === undefined ? usable[0] : usable.find(entry => entry.id === preference.plan);
}

export type ZoneStatus = 'off' | 'loading' | 'error' | 'none' | 'missing' | 'unavailable' | 'covered' | 'ready';

/**
 * What a start does about the temporary zone. Only `off`, `none` and `covered` start the plain
 * way by themselves; `ready` adds the zone; every other status means the person asked for a
 * zone that cannot be applied right now, so the start waits for an explicit decision.
 */
export function zoneStatus(input: { preference: ZonePreference; plans: readonly SavedLivingKitchen[] | undefined; failed: boolean;
  map: MapData | undefined; supported: boolean }): { status: ZoneStatus; zones: SavedLivingKitchen[]; zone?: SavedLivingKitchen } {
  const zones = usableZones(input.plans, input.map);
  const zone = chosenZone(zones, input.preference);
  const status: ZoneStatus = !input.preference.enabled ? 'off' : input.failed ? 'error' : input.plans === undefined ? 'loading'
    : zones.length === 0 ? 'none' : !zone ? 'missing' : input.map && zoneCovered(zone, input.map) ? 'covered'
    : !input.supported ? 'unavailable' : 'ready';
  return { status, zones, ...(zone ? { zone } : {}) };
}

export const zoneNeedsDecision = (status: ZoneStatus) => status === 'loading' || status === 'error' || status === 'missing' || status === 'unavailable';

/** This computer reports that a hold for a shortcut run can be made and released now. */
export function zoneSupported(snapshot: Snapshot, coordinationFresh: boolean): boolean {
  return snapshot.coordinationArmed === true && coordinationFresh && snapshot.mapHoldReady === true &&
    snapshot.mapHoldRelease === true && snapshot.shortcutProtocol === 2 && !snapshot.sharedRun;
}

/**
 * The hold this page asked for is in place and the engine accepts commands under it. The run
 * id is the id of the request that made it, so another hold is never taken for ours.
 */
export function zoneHeld(snapshot: Snapshot, coordinationFresh: boolean, run: string): boolean {
  const hold = snapshot.sharedRun;
  return snapshot.coordinationArmed === true && coordinationFresh && hold?.id === run && hold.mapHold === 'held' &&
    hold.nativeHoldControl === true && hold.mapHeld === true;
}

export function zoneCommand(map: MapData, shortcut: SavedLivingKitchen): Extract<Command, { kind: 'coordinatedShortcut' }> | undefined {
  if (!map.revision) return;
  return { kind: 'coordinatedShortcut', floor: map.id, revision: map.revision, shortcut, overrides: {},
    mapOnly: true, releaseAfterCleaning: true };
}

/**
 * Polls a condition that depends on state the page receives on its own, up to a limit measured
 * on the monotonic clock. Answers false at the limit or as soon as the signal aborts.
 */
export function waitFor(condition: () => boolean, limitMs: number, signal?: AbortSignal, stepMs = 400): Promise<boolean> {
  const end = performance.now() + limitMs;
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: boolean) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(value); };
    const onAbort = () => finish(false);
    const check = () => {
      if (signal?.aborted) finish(false);
      else if (performance.now() >= end) finish(false);
      else if (condition()) finish(true);
      else timer = setTimeout(check, stepMs);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
}
