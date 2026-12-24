import { useEffect, useState, type RefObject } from 'react';
import type { NativeShortcutDetail, SavedLivingKitchen } from '../../../../packages/api-contracts';
import { decodeSavedLivingKitchen } from '../../../../packages/api-contracts/decode';
import { read } from '../api';
import {
  mapZone,
  shortcutZonePreference,
  zoneAfterDrying,
  zoneBlocks,
  zoneBounds,
  zoneStatus,
  zoneSupported,
} from '../nativeShortcutZone';
import { useZonePreference } from '../useZonePreference';
import type { NativeShortcutsProps } from './types';

/** The temporary zone that a shortcut cleans around: the saved zones, the choice and what the map holds now. */
export function useShortcutZone({
  device,
  map,
  mapReady,
  canStart,
  canStartHeld,
  canYield,
  canStop,
  snapshot,
  coordinationFresh,
  run,
  visible,
  selection,
  details,
  mapMatches,
  activeStart,
}: NativeShortcutsProps & {
  visible: boolean;
  selection?: number;
  details?: NativeShortcutDetail;
  mapMatches: boolean;
  activeStart: RefObject<boolean>;
}) {
  const plansEndpoint = map?.id
    ? `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}/exclusion-plans`
    : undefined;
  const [plans, setPlans] = useState<SavedLivingKitchen[]>();
  const [plansFailed, setPlansFailed] = useState(false);
  const [preference, changePreference] = useZonePreference(device);
  const [removingZone, setRemovingZone] = useState(false);

  useEffect(() => {
    // Plans of another map or an earlier read are never shown while a new read is under way.
    setPlans(undefined);
    setPlansFailed(false);
    if (!visible || !plansEndpoint) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A restarting engine refuses until it has selected the robot and loaded the map,
    // so a failed read is asked again while this dialog stays open.
    const load = () =>
      read(plansEndpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal)
        .then(value => {
          if (!controller.signal.aborted) {
            setPlans(value);
            setPlansFailed(false);
          }
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setPlansFailed(true);
          timer = setTimeout(load, 3000);
        });
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [visible, plansEndpoint, map?.revision]);

  const chosen = selection === undefined ? preference : shortcutZonePreference(preference, selection);
  const {
    status: zoneNow,
    zones,
    zone,
  } = zoneStatus({
    preference: chosen,
    plans,
    failed: plansFailed,
    map: details && !mapMatches ? undefined : map,
    supported: mapReady && (canYield ? zoneAfterDrying : zoneSupported)(snapshot, coordinationFresh),
    busy: snapshot.workActive === true,
    onMap: mapZone(snapshot, coordinationFresh),
  });
  // A zone the person already added stays as it is: the shortcut starts at once and cleans around it.
  const heldZone = zoneNow === 'held' ? snapshot.sharedRun?.id : undefined;
  const startable = heldZone ? canStartHeld || canYield : (canStart || canYield) && !zoneBlocks(zoneNow);
  const zoneOn = (id: number) => shortcutZonePreference(preference, id).enabled;
  const toggleZone = (id: number) =>
    changePreference({ ...preference, shortcuts: { ...preference.shortcuts, [id]: !zoneOn(id) } });
  const exclusion =
    chosen.enabled && zone && (zoneNow === 'ready' || zoneNow === 'covered' || zoneNow === 'held')
      ? zoneBounds(zone)
      : undefined;
  const zonesExist = !!plans?.length;

  async function removeZone() {
    const hold = snapshot.sharedRun?.id;
    if (!hold || removingZone || activeStart.current || !canStop) return;
    setRemovingZone(true);
    try {
      await run({ kind: 'removeMapHold', run: hold });
    } finally {
      setRemovingZone(false);
    }
  }

  return {
    preference,
    changePreference,
    chosen,
    zoneNow,
    zones,
    zone,
    heldZone,
    startable,
    zoneOn,
    toggleZone,
    exclusion,
    zonesExist,
    removingZone,
    removeZone,
  };
}
