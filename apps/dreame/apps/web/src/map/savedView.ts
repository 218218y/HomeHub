import type { MapData, MapPreference as View, Point } from '../../../../packages/api-contracts';
import { normalize } from '../../../../packages/map-renderer/transform';

export type { View };

const minZoom = 0.65;
const maxZoom = 4;
export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export const defaultView: View = { zoom: 1, offset: [0, 0], rotation: 0 };
export function validView(value: View | null): value is View {
  return Boolean(
    value &&
    [0, 90, 180, 270].includes(value.rotation) &&
    value.zoom >= minZoom &&
    value.zoom <= maxZoom &&
    Array.isArray(value.offset) &&
    value.offset.length === 2 &&
    value.offset.every(n => Number.isFinite(n) && Math.abs(n) <= 2),
  );
}
export function sameGeometry(a: View, b: View) {
  return a.rotation === b.rotation && a.zoom === b.zoom && a.offset[0] === b.offset[0] && a.offset[1] === b.offset[1];
}
export function readView(key: string, legacy: string): View {
  try {
    const rotation = Number(localStorage.getItem(legacy) ?? 0);
    const raw: View | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    const angle = raw?.rotation ?? rotation;
    const offset = raw?.offset;
    return {
      rotation: Number.isFinite(angle) ? normalize(angle) : 0,
      zoom: Number.isFinite(raw?.zoom) ? clamp(raw!.zoom!, minZoom, maxZoom) : 1,
      changedAt:
        validView(raw) && Number.isSafeInteger(raw.changedAt) && raw.changedAt! > 0 ? raw.changedAt : undefined,
      offset:
        Array.isArray(offset) && offset.length === 2 && offset.every(n => typeof n === 'number' && Number.isFinite(n))
          ? [clamp(offset[0], -2, 2), clamp(offset[1], -2, 2)]
          : [0, 0],
    };
  } catch {
    return defaultView;
  }
}

export const viewKeys = (deviceId: string, mapId: string | undefined) => ({
  current: `dreame.mapView.${deviceId}.${mapId}`,
  legacy: `dreame.rotation.${deviceId}.${mapId}`,
});

/** The angle the main map is shown at: the map's own rotation plus the one the viewer chose. */
export function savedMapAngle(map: MapData, deviceId: string) {
  const keys = viewKeys(deviceId, map.id);
  return normalize((map.rotation ?? 0) + readView(keys.current, keys.legacy).rotation);
}

/** The view after zooming, with the point that was under `from` now under `to`. */
export function scaledView(initial: View, next: number, from: Point, to: Point, size: Point): View {
  const proportion = clamp(next, minZoom, maxZoom);
  const ratio = proportion / initial.zoom;
  const shift = (axis: 0 | 1) =>
    clamp(
      (to[axis] + (size[axis] / 2 + initial.offset[axis] * size[axis] - from[axis]) * ratio - size[axis] / 2) /
        Math.max(1, size[axis]),
      -2,
      2,
    );
  return { ...initial, zoom: proportion, offset: [shift(0), shift(1)] };
}

export function panOffset(start: Point, end: Point, original: Point, size: Point): Point {
  return [
    clamp(original[0] + (end[0] - start[0]) / Math.max(1, size[0]), -2, 2),
    clamp(original[1] + (end[1] - start[1]) / Math.max(1, size[1]), -2, 2),
  ];
}
