import type { Bounds, Command, MapData, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts/index.ts';
import { containsExclusion } from './livingKitchenPlan.ts';

// The temporary exclusion zone of a private shortcut, applied to the map for one
// cloud-shortcut run. The zone is added first, the cloud shortcut then cleans on
// the changed map, and the engine removes the zone when the cleaning has ended.

// `plan` is the chosen zone. `enabled` is the default for a shortcut that has no
// choice of its own in `shortcuts`, keyed by the robot's shortcut number.
export type ZonePreference = { enabled: boolean; plan?: string; shortcuts?: Record<string, boolean> };

const preferenceKey = (device: string) => `dreame.nativeZone.${device}`;

export function readZonePreference(
  device: string,
  storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage,
): ZonePreference {
  try {
    const value = JSON.parse(storage?.getItem(preferenceKey(device)) ?? 'null');
    if (value && typeof value === 'object' && !Array.isArray(value))
      return {
        enabled: value.enabled !== false,
        ...(typeof value.plan === 'string' ? { plan: value.plan } : {}),
        ...shortcutChoices(value.shortcuts),
      };
  } catch {
    /* A damaged note means the default. */
  }
  return { enabled: true };
}

function shortcutChoices(value: unknown): Pick<ZonePreference, 'shortcuts'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = Object.entries(value).filter(
    ([id, enabled]) => /^[1-9]\d{0,9}$/.test(id) && typeof enabled === 'boolean',
  );
  return entries.length ? { shortcuts: Object.fromEntries(entries) as Record<string, boolean> } : {};
}

/** The preference a start of this shortcut follows. */
export function shortcutZonePreference(preference: ZonePreference, id: number): ZonePreference {
  return { ...preference, enabled: preference.shortcuts?.[id] ?? preference.enabled };
}

export function writeZonePreference(
  device: string,
  preference: ZonePreference,
  storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage,
) {
  try {
    storage?.setItem(preferenceKey(device), JSON.stringify(preference));
  } catch {
    /* The choice then lasts for this visit only. */
  }
}

/**
 * Saved area coordinates remain usable when the same floor gets a new revision.
 * The engine checks the active saved floor, floor pixels and actual restrictions.
 */
export function usableZones(
  plans: readonly SavedLivingKitchen[] | undefined,
  map: MapData | undefined,
): SavedLivingKitchen[] {
  if (!map?.revision) return [];
  return (plans ?? []).filter(entry => {
    if (entry.format !== 2) return false;
    const [a, b, c, d] = zoneBounds(entry);
    return (
      [a, b, c, d].every(Number.isFinite) &&
      c - a >= 100 &&
      d - b >= 100 &&
      a >= map.bounds[0] &&
      b >= map.bounds[1] &&
      c <= map.bounds[2] &&
      d <= map.bounds[3]
    );
  });
}

export function zoneBounds(entry: SavedLivingKitchen): Bounds {
  const [a, b, c, d] = entry.calibration.tableExclusion;
  const margin = entry.calibration.marginMm;
  return [a - margin, b - margin, c + margin, d + margin];
}

/** A no-go zone on the map already holds the whole zone: the map needs no change. */
export function zoneCovered(entry: SavedLivingKitchen, map: MapData): boolean {
  return map.noGo.some(rect => containsExclusion(rect, zoneBounds(entry)));
}

/**
 * The remembered zone. A remembered zone that no longer exists is never replaced by another
 * one without the person choosing; only a person who never chose gets the first.
 */
export function chosenZone(
  usable: readonly SavedLivingKitchen[],
  preference: ZonePreference,
): SavedLivingKitchen | undefined {
  return preference.plan === undefined ? usable[0] : usable.find(entry => entry.id === preference.plan);
}

/**
 * The temporary zone that is on the map now. `manual` was added by the person and stays until
 * they remove it; `shortcut` was added for one shortcut run and ends with it; `changing` is not
 * settled: it is being added or removed, or its state is not known at this moment.
 */
export type MapZone = 'manual' | 'shortcut' | 'changing';

export function mapZone(snapshot: Snapshot, coordinationFresh: boolean): MapZone | undefined {
  const hold = snapshot.coordinationArmed === true ? snapshot.sharedRun : undefined;
  if (!hold?.mapHold) return;
  if (!coordinationFresh || hold.mapHold !== 'held' || hold.nativeHoldControl !== true || hold.mapHeld !== true)
    return 'changing';
  return hold.forShortcut === true ? 'shortcut' : 'manual';
}

export type ZoneStatus =
  | 'off'
  | 'loading'
  | 'error'
  | 'none'
  | 'missing'
  | 'unavailable'
  | 'busy'
  | 'covered'
  | 'ready'
  | 'held'
  | 'heldOff'
  | 'heldOther'
  | 'heldShortcut'
  | 'heldChanging';

/**
 * What a start does about the temporary zone. `off`, `none` and `covered` start the plain way by
 * themselves; `ready` adds the zone; `held` cleans around the zone the person already added and
 * leaves it there. The other `held…` statuses mean the map does not match what was asked for, so
 * a start waits until that zone is removed. `busy` means only that the robot is doing something
 * else: nothing can start now, with or without the zone. Every remaining status means the person
 * asked for a zone that cannot be applied right now, so the start waits for an explicit decision.
 */
export function zoneStatus(input: {
  preference: ZonePreference;
  plans: readonly SavedLivingKitchen[] | undefined;
  failed: boolean;
  map: MapData | undefined;
  supported: boolean;
  busy?: boolean;
  onMap?: MapZone;
}): { status: ZoneStatus; zones: SavedLivingKitchen[]; zone?: SavedLivingKitchen } {
  const zones = usableZones(input.plans, input.map);
  const zone = chosenZone(zones, input.preference);
  // The zone on the map decides first: a list that is unread or empty does not change what is there.
  const held: ZoneStatus | undefined =
    input.onMap === undefined
      ? undefined
      : input.onMap === 'changing'
        ? 'heldChanging'
        : input.onMap === 'shortcut'
          ? 'heldShortcut'
          : !input.preference.enabled
            ? 'heldOff'
            : zone && input.map && !zoneCovered(zone, input.map)
              ? 'heldOther'
              : 'held';
  const status: ZoneStatus =
    held ??
    (!input.preference.enabled
      ? 'off'
      : input.failed
        ? 'error'
        : input.plans === undefined
          ? 'loading'
          : input.plans.length === 0 && input.preference.plan === undefined
            ? 'none'
            : !zone
              ? 'missing'
              : input.map && zoneCovered(zone, input.map)
                ? 'covered'
                : input.supported
                  ? 'ready'
                  : input.busy
                    ? 'busy'
                    : 'unavailable');
  return { status, zones, ...(zone ? { zone } : {}) };
}

export const zoneNeedsDecision = (status: ZoneStatus) =>
  status === 'loading' || status === 'error' || status === 'missing' || status === 'unavailable';

/** The temporary zone on the map contradicts what was asked for; only its removal lets a start go on. */
export const zoneBlocks = (status: ZoneStatus) =>
  status === 'heldOff' || status === 'heldOther' || status === 'heldShortcut' || status === 'heldChanging';

/** This computer reports that a hold for a shortcut run can be made and released now. */
export function zoneSupported(snapshot: Snapshot, coordinationFresh: boolean): boolean {
  if (snapshot.localExecution === true) return snapshot.exclusionBusy !== true && !snapshot.sharedRun;
  return (
    snapshot.coordinationArmed === true &&
    coordinationFresh &&
    snapshot.mapHoldReady === true &&
    snapshot.mapHoldRelease === true &&
    snapshot.shortcutProtocol === 2 &&
    !snapshot.sharedRun
  );
}

/**
 * No computer offers to make a hold while the pads are drying, because the robot is not free.
 * That says nothing about its version; what it can do is known only once the drying has stopped.
 */
export function zoneAfterDrying(snapshot: Snapshot, coordinationFresh: boolean): boolean {
  return snapshot.localExecution === true
    ? zoneSupported(snapshot, coordinationFresh)
    : snapshot.coordinationArmed === true && coordinationFresh && !snapshot.sharedRun;
}

/** An available computer runs the robot but cannot make and release such a hold: only an update changes that. */
export function zoneNeedsUpdate(snapshot: Snapshot): boolean {
  return (
    snapshot.coordinationArmed === true &&
    !snapshot.sharedRun &&
    (snapshot.mapHoldReady === true || snapshot.coordinatedPlansReady === true)
  );
}

/**
 * The hold this page asked for is in place and the engine accepts commands under it. The run
 * id is the id of the request that made it, so another hold is never taken for ours.
 */
export function zoneHeld(snapshot: Snapshot, coordinationFresh: boolean, run: string): boolean {
  const hold = snapshot.sharedRun;
  return (
    snapshot.coordinationArmed === true &&
    coordinationFresh &&
    hold?.id === run &&
    hold.mapHold === 'held' &&
    hold.nativeHoldControl === true &&
    hold.mapHeld === true
  );
}

export function zoneCommand(
  map: MapData,
  shortcut: SavedLivingKitchen,
): Extract<Command, { kind: 'coordinatedShortcut' }> | undefined {
  if (!map.revision) return;
  return {
    kind: 'coordinatedShortcut',
    floor: map.id,
    revision: map.revision,
    shortcut,
    overrides: {},
    mapOnly: true,
    releaseAfterCleaning: true,
  };
}

/**
 * Polls a condition that depends on state the page receives on its own, up to a limit measured
 * on the monotonic clock. Answers false at the limit or as soon as the signal aborts.
 */
export function waitFor(
  condition: () => boolean,
  limitMs: number,
  signal?: AbortSignal,
  stepMs = 400,
): Promise<boolean> {
  const end = performance.now() + limitMs;
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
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
