import { useEffect, useRef } from 'react';
import type { SavedLivingKitchen } from '../../../../packages/api-contracts';
import { decodeExclusionRun } from '../../../../packages/api-contracts/decode';
import { read } from '../api';
import { stoppableDrying, yieldDrying } from '../dryingYield';
import { usableZones, zoneCovered } from '../nativeShortcutZone';
import { useZonePreference } from '../useZonePreference';
import type { PlanZonesProps } from './types';
import type { ZoneRecords } from './useZoneRecords';
import { zoneBlocked } from './zoneBlocked';

/** Which zone the row acts on, whether it is on the map now, and putting it there or taking it away. */
export function useZoneRun(
  { device, floor, map, csrf, snapshot, mapReady, readOnly, canStart, canStop, canHold, canYield, run }: PlanZonesProps,
  records: ZoneRecords,
) {
  const { runEndpoint, saved, runState, runReadFailed, setRunState, busy, setBusy } = records;
  const { setProblem, setNotice, inFlight, exclusive } = records;
  const [preference, changePreference] = useZonePreference(device);
  const coordinated = snapshot.coordinationArmed === true;
  const sharedHold = snapshot.sharedRun?.mapHold;
  const held = runState?.phase === 'held';
  const localActive = !!runState && !['idle', 'completed', 'interrupted', 'held'].includes(runState.phase);
  const coordinationKnown = snapshot.coordinationUnknown !== true && !!snapshot.coordinationUpdatedAt;
  const active = Boolean(snapshot.sharedRun || snapshot.exclusionBusy || localActive);
  const locked = busy || readOnly || !map || !mapReady || saved === undefined;
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);
  const canApply =
    canStart && !active && !held && !!map?.revision && mapReady && !!runState && (!coordinated || canHold);
  // What a change that first waits for the drying to stop must see: the newest props.
  const latest = useRef({ canApply, snapshot, map, run });
  latest.current = { canApply, snapshot, map, run };
  const owner = (entry: SavedLivingKitchen) => held && runState?.plan === entry.id && runState.floor === floor;

  const usable = usableZones(saved, map);
  // The zone the row acts on. A held zone is always the one shown, and a chosen zone
  // that no longer exists is never replaced without the person choosing.
  const current =
    saved?.find(owner) ??
    (preference.plan === undefined ? (usable[0] ?? saved?.[0]) : saved?.find(entry => entry.id === preference.plan));
  const ownsCurrent = !!current && owner(current);
  const applied = !!sharedHold || (ownsCurrent && !coordinated);
  const coveredCurrent = !!current && !!map && zoneCovered(current, map);
  const yields = canYield && !active && !held && !!runState && (!coordinated || coordinationKnown);
  const toggleDisabled = sharedHold
    ? !canStop || busy || sharedHold === 'removing'
    : applied
      ? busy || !canStop
      : locked || (!!current && (!(canApply || yields) || coveredCurrent || !usable.includes(current)));
  const blocked =
    toggleDisabled && !applied && !busy
      ? zoneBlocked({
          snapshot,
          readOnly,
          mapReady,
          active,
          local: localActive || held,
          known: saved !== undefined && runState !== undefined,
          runReadFailed,
          fits: !current || usable.includes(current),
          covered: coveredCurrent,
          coordinated,
          coordinationKnown,
          canHold,
        })
      : undefined;

  async function perform(entry: SavedLivingKitchen, action: 'apply' | 'remove') {
    const { map, run } = latest.current;
    if (
      inFlight.current ||
      readOnly ||
      (action === 'apply' && !latest.current.canApply) ||
      (action === 'remove' && (!owner(entry) || !canStop))
    )
      return;
    await exclusive(async () => {
      try {
        if (coordinated && action === 'apply' && map?.revision) {
          await run({
            kind: 'coordinatedShortcut',
            floor,
            revision: map.revision,
            shortcut: entry,
            overrides: {},
            mapOnly: true,
          });
        } else {
          const state = await read(
            runEndpoint,
            decodeExclusionRun,
            'POST',
            { id: entry.id, action, ...(action === 'apply' ? { expected: entry } : {}) },
            csrf,
          );
          setRunState(state);
        }
      } catch {
        setProblem('planManualFailed');
        setRunState(undefined);
      }
    });
  }
  async function applyAfterDrying(entry: SavedLivingKitchen) {
    if (inFlight.current || readOnly || !canYield) return;
    const controller = (flight.current = new AbortController());
    inFlight.current = true;
    setBusy(true);
    setProblem(undefined);
    setNotice('zoneStoppingDrying');
    let outcome: Awaited<ReturnType<typeof yieldDrying>> = 'stopFailed';
    try {
      outcome = await yieldDrying({
        stop: () => latest.current.run({ kind: 'stopDry' }),
        signal: controller.signal,
        drying: () => stoppableDrying(latest.current.snapshot),
        ready: () => latest.current.canApply,
      });
    } catch {
      /* Not seen to stop. */
    }
    inFlight.current = false;
    setBusy(false);
    setNotice(undefined);
    if (controller.signal.aborted) return;
    if (outcome === 'ready') await perform(entry, 'apply');
    else setProblem(outcome === 'stopFailed' ? 'zoneDryingNotStopped' : 'zoneDryingNotReady');
  }

  return {
    preference,
    changePreference,
    coordinated,
    coordinationKnown,
    sharedHold,
    held,
    localActive,
    locked,
    canApply,
    owner,
    usable,
    current,
    applied,
    yields,
    toggleDisabled,
    blocked,
    perform,
    applyAfterDrying,
  };
}
export type ZoneRun = ReturnType<typeof useZoneRun>;
