import type { MapData, Snapshot } from '../../../packages/api-contracts';

type MapCatalog = Pick<Snapshot, 'maps' | 'activeMap' | 'navigationMap'>;

// The bridge resolves point-navigation authority from the complete raw
// catalog. Do not infer it from a filtered list of renderable maps.
export function selectMaps(snapshot: MapCatalog, selected: string) {
  const active = snapshot.maps.find(map => map.id === snapshot.activeMap);
  const dashboard = snapshot.maps.find(map => map.id === selected) ?? active ?? snapshot.maps[0];
  // Older snapshots without the field retain the strict active-floor rule.
  // An explicit null from the bridge overrides even a reported active floor.
  const navigation =
    snapshot.navigationMap === undefined ? active : snapshot.maps.find(map => map.id === snapshot.navigationMap);
  return { dashboard, active, navigation, drive: navigation ?? active ?? dashboard };
}

// Displaying cached geometry does not authorize a physical navigation command.
export function driveTargetMap(
  active: ReturnType<typeof selectMaps>['navigation'],
  geometry: { map?: MapData; current: boolean },
) {
  if (
    !active?.revision ||
    !geometry.current ||
    geometry.map?.id !== active.id ||
    geometry.map.revision !== active.revision
  )
    return undefined;
  return { id: active.id, revision: active.revision };
}
