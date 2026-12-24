import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import type { Bounds, SavedLivingKitchen } from '../../../../packages/api-contracts';
import type { PassCount } from '../cleaningPassPlan';
import { appendCleaningZone, replaceCleaningZone } from '../cleaningZones';
import type { Scope } from '../MapView';

type Input = {
  view: string;
  demo: boolean;
  deviceId?: string;
  mapId: string;
  revision: string;
  separatePassesAvailable: boolean;
};

/** What the person chose for the next cleaning. A running job never changes it. */
export function useCleaningDraft({ view, demo, deviceId, mapId, revision, separatePassesAvailable }: Input) {
  const [scope, setScope] = useState<Scope>('all');
  const [rooms, setRooms] = useState<number[]>([]);
  const [zones, setZones] = useState<Bounds[]>([]);
  const [passes, setPasses] = useState(1);
  const [separateSelected, setSeparate] = useState(false);
  const [sweepPasses, setSweepPasses] = useState<PassCount>(1);
  const [mopPasses, setMopPasses] = useState<PassCount>(2);
  const [areaChoice, setAreaChoice] = useState<{ view: string; floor: string; area: SavedLivingKitchen }>();
  const independent = separatePassesAvailable && separateSelected;
  const selectedArea =
    independent && areaChoice?.view === view && areaChoice.floor === mapId ? areaChoice.area : undefined;

  // Rooms and zones belong to one version of one map.
  useLayoutEffect(() => {
    setRooms([]);
    setZones([]);
  }, [demo, mapId, revision, deviceId]);
  useEffect(() => {
    setScope('all');
    setPasses(1);
    setSeparate(false);
    setSweepPasses(1);
    setMopPasses(2);
  }, [view]);
  useEffect(() => {
    if (!separatePassesAvailable) setSeparate(false);
    if (!independent) setAreaChoice(undefined);
  }, [separatePassesAvailable, independent]);

  const toggleRoom = useCallback((id: number) => {
    setRooms(current => (current.includes(id) ? current.filter(room => room !== id) : [...current, id]));
  }, []);
  const addZone = useCallback((bounds: Bounds) => {
    setZones(current => appendCleaningZone(current, bounds));
  }, []);
  const updateZone = useCallback((index: number, expected: Bounds, next: Bounds) => {
    setZones(current => replaceCleaningZone(current, index, expected, next));
  }, []);
  const removeZone = useCallback((index: number) => {
    setZones(current => current.filter((_, i) => i !== index));
  }, []);
  const clearZones = useCallback(() => setZones([]), []);
  return {
    scope,
    rooms,
    zones,
    passes,
    sweepPasses,
    mopPasses,
    independent,
    selectedArea,
    toggleRoom,
    addZone,
    updateZone,
    removeZone,
    clearZones,
    setPasses,
    setSweepPasses,
    setMopPasses,
    selectScope(value: Scope) {
      setScope(value);
      setZones([]);
      setRooms([]);
      setPasses(1);
    },
    /** The next value of the one shared count; for rooms, 0 leaves each room its own. */
    cyclePasses: () => setPasses(current => (scope === 'rooms' ? (current + 1) % 4 : (current % 3) + 1)),
    loadRooms(selected: number[], count: number) {
      setRooms(selected);
      setPasses(count);
    },
    toggleSeparate() {
      if (!independent) setPasses(1);
      setSeparate(!independent);
    },
    chooseArea: (area?: SavedLivingKitchen) => setAreaChoice(area ? { view, floor: mapId, area } : undefined),
    /** The area was used; a choice made meanwhile stays. */
    releaseArea: (area: SavedLivingKitchen) => setAreaChoice(choice => (choice?.area === area ? undefined : choice)),
    applyPasses(value: { passes: number; sweepPasses: PassCount; mopPasses: PassCount; separate: boolean }) {
      setPasses(value.passes);
      setSweepPasses(value.sweepPasses);
      setMopPasses(value.mopPasses);
      setSeparate(value.separate);
    },
    /** Entering or leaving the demonstration starts a new choice; the counts stay. */
    restart() {
      setSeparate(false);
      setScope('all');
      setRooms([]);
      setZones([]);
    },
  };
}

export type CleaningDraft = ReturnType<typeof useCleaningDraft>;
