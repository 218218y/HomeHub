import type { MapData, Snapshot } from '../../../packages/api-contracts';

type MapCatalog = Pick<Snapshot, 'maps' | 'activeMap'>;

// A saved map is useful for observation even before the robot identifies its
// active floor. Never promote the selected/first saved floor to active status.
export function selectMaps(snapshot: MapCatalog, selected: string) {
  const active = snapshot.maps.find(map => map.id === snapshot.activeMap);
  const dashboard = snapshot.maps.find(map => map.id === selected) ?? active ?? snapshot.maps[0];
  return { dashboard, active, drive: active ?? dashboard };
}

// Displaying cached geometry does not authorize a physical navigation command.
export function driveTargetMap(active: ReturnType<typeof selectMaps>['active'], geometry: { map?: MapData; current: boolean }) {
  if (!active?.revision || !geometry.current || geometry.map?.id !== active.id || geometry.map.revision !== active.revision) return undefined;
  return { id: active.id, revision: active.revision };
}
