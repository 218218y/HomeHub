import { useEffect, useState } from 'react';
import type { MapData, Phase, Snapshot } from '../../../../packages/api-contracts';
import { loadLiveMap, read, runtimePath } from '../api';
import { MapRepository } from '../map-repository';
import { driveTargetMap, selectMaps } from '../mapSelection';
import { useLiveMap } from '../useLiveMap';
import type { RobotView } from './useRobotView';

type Input = {
  snapshot: Snapshot;
  demoMaps?: Record<string, MapData>;
  /** The service answers and its live updates arrive. */
  connected: boolean;
  clock: number;
  robotView: RobotView;
};

/** A robot that stands, on the floor or in the station, sends no new path. What it sent before is still right. */
const movingPhases: ReadonlySet<Phase> = new Set(['cleaning', 'returning', 'unknown']);

/** The floor on the dashboard, the floor for driving, and how old each of them is. */
export function useDashboardMaps({ snapshot, demoMaps, connected, clock, robotView }: Input) {
  const demo = demoMaps !== undefined;
  const { view } = robotView;
  const deviceId = snapshot.device?.id;
  const [floor, setFloor] = useState('');
  useEffect(() => setFloor(''), [view]);
  const [repository] = useState(() => new MapRepository(loadLiveMap));
  const selected = selectMaps(snapshot, floor);
  const id = selected.dashboard?.id ?? '';
  const revision = selected.dashboard?.revision ?? '';
  const resource = useLiveMap(
    repository,
    demo ? undefined : deviceId,
    id,
    revision,
    selected.dashboard?.overlayRevision,
  );
  const current = demo || resource.current;
  const drive = useDriveMap({
    repository,
    selected,
    resource,
    snapshot,
    deviceId: demo ? undefined : deviceId,
  });
  const planFloor = usePlanFloor(view, selected.active?.id) ?? selected.dashboard?.id;

  const live = current && snapshot.live?.id === id ? snapshot.live : undefined;
  const geometryTime = snapshot.freshness?.geometryAt;
  const progressTime = live ? snapshot.freshness?.progressAt : undefined;
  const stale =
    !demo &&
    (snapshot.connection === 'stale' || !connected || (geometryTime !== undefined && clock - geometryTime > 240_000));
  const onActiveMap = !!selected.active && selected.active.id === id;
  const dockReading =
    !demo &&
    !stale &&
    snapshot.liveDock &&
    snapshot.liveDock.id === snapshot.activeMap &&
    Math.abs(clock - snapshot.liveDock.observedAt) <= 240_000
      ? snapshot.liveDock
      : undefined;
  const dockOn = (map: string, shown: string) =>
    dockReading?.id === map && dockReading.revision === shown ? dockReading : undefined;
  return {
    repository,
    id,
    revision,
    setFloor,
    map: demo ? demoMaps[id] : resource.map,
    current,
    failed: resource.error,
    retry: resource.retry,
    live,
    stale,
    progressStale:
      !demo &&
      Boolean(snapshot.cleaningJob) &&
      movingPhases.has(snapshot.phase) &&
      (progressTime == null || clock - progressTime > 90_000),
    onActiveMap,
    /** The floor on screen is the robot's own, complete and recent. */
    usable: current && onActiveMap && !stale,
    updatedAt: demo
      ? snapshot.updatedAt
      : current
        ? Math.max(geometryTime ?? 0, progressTime ?? 0) || snapshot.updatedAt
        : undefined,
    liveDock: current ? dockOn(id, revision) : undefined,
    active: selected.active,
    navigation: selected.navigation,
    planFloor,
    drive: { ...drive, liveDock: drive.geometry.current ? dockOn(drive.id, drive.revision) : undefined },
  };
}

export type DashboardMaps = ReturnType<typeof useDashboardMaps>;

// Point navigation uses the floor resolved by the bridge (including an
// unambiguous single-floor catalog), independently of room-edit authority.
function useDriveMap(input: {
  repository: MapRepository;
  selected: ReturnType<typeof selectMaps>;
  resource: ReturnType<typeof useLiveMap>;
  snapshot: Snapshot;
  deviceId?: string;
}) {
  const { selected, resource, snapshot } = input;
  const dashboard = selected.dashboard?.id ?? '';
  const id = selected.drive?.id ?? '';
  const revision = selected.drive?.revision ?? '';
  const own = useLiveMap(
    input.repository,
    id !== dashboard ? input.deviceId : undefined,
    id,
    revision,
    selected.drive?.overlayRevision,
  );
  const geometry = id === dashboard ? resource : own;
  return {
    id,
    revision,
    geometry,
    live: selected.navigation && geometry.current && snapshot.live?.id === id ? snapshot.live : undefined,
    target: driveTargetMap(selected.navigation, geometry),
  };
}

// A robot between floors reports none; its areas stay those of the last one.
function usePlanFloor(view: string, active: string | undefined) {
  const [last, setLast] = useState<{ view: string; id: string }>();
  useEffect(() => {
    if (active) setLast({ view, id: active });
  }, [active, view]);
  return active ?? (last?.view === view ? last.id : undefined);
}

/** Asks the robot itself for its map and its position. */
export function requestMap(snapshot: Snapshot, csrf: string, signal?: AbortSignal) {
  return read(
    runtimePath(`/devices/${encodeURIComponent(snapshot.device?.id ?? '')}/map-refresh`, snapshot),
    value => (typeof value === 'object' && value && 'status' in value ? value.status : undefined),
    'POST',
    {},
    csrf,
    signal,
  );
}

/** Asks the robot for its map now, when the person requests it. */
export function useMapRefresh(input: {
  snapshot: Snapshot;
  csrf: string;
  robotView: RobotView;
  /** Reads the session and the map again. */
  reload: () => void;
}) {
  const { snapshot, csrf, robotView, reload } = input;
  const { setNotice, isCurrent } = robotView;
  const deviceId = snapshot.device?.id;
  const [refreshing, setRefreshing] = useState(false);
  async function refresh() {
    if (!deviceId || !csrf || refreshing) return;
    setRefreshing(true);
    try {
      setNotice();
      const status = await requestMap(snapshot, csrf);
      if (!isCurrent()) return;
      reload();
      if (status === 'confirmed') setNotice('mapRefreshConfirmed');
      if (status === 'unconfirmed') setNotice('mapRefreshUnconfirmed');
      if (status === 'unavailable') setNotice('mapLoadFailed');
    } catch {
      setNotice('mapLoadFailed');
    } finally {
      setRefreshing(false);
    }
  }
  return { refreshing, refresh };
}
