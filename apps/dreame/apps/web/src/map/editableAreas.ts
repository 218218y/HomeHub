import type { Bounds, MapData } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';

/** A rectangle on the map that can be moved, resized and removed: the protected area, or a chosen zone. */
export type EditableArea = {
  id: string;
  kind: 'exclusion' | 'zone' | 'furniture';
  bounds: Bounds;
  limits: Bounds;
  minimumSize: number;
  label: string;
  removeLabel: string;
  onChange: (bounds: Bounds) => void;
  onRemove: () => void;
};

export type AreaResize = {
  bounds: Bounds;
  limits: Bounds;
  onChange: (bounds: Bounds) => void;
  onRemove: () => void;
};

type T = (key: TextKey) => string;

export const zoneAreaId = (index: number) => `zone-${index}`;

export function exclusionArea(resize: AreaResize, t: T): EditableArea {
  return {
    ...resize,
    id: 'exclusion',
    kind: 'exclusion',
    minimumSize: 100,
    label: t('planMoveArea'),
    removeLabel: t('planRemoveOnMap'),
  };
}

export function zoneAreas(input: {
  zones: Bounds[];
  map: MapData;
  demo: boolean;
  t: T;
  update: (index: number, expected: Bounds, next: Bounds) => void;
  remove: (index: number) => void;
}): EditableArea[] {
  const { zones, map, demo, t, update, remove } = input;
  // Native zone preparation requires >=100 mm and strictly more than two
  // grid cells, including rounded wire coordinates. Demo uses a smaller grid.
  const minimumSize = Math.max(demo ? 1 : 100, Math.ceil(2 * (map.gridSize ?? (demo ? 5 : 50))) + 2);
  return zones.map((bounds, index) => ({
    id: zoneAreaId(index),
    kind: 'zone',
    bounds,
    limits: map.bounds,
    minimumSize,
    label: `${t('zoneMoveArea')} ${index + 1}`,
    removeLabel: `${t('zoneRemoveOnMap')} ${index + 1}`,
    onChange: next => update(index, bounds, next),
    onRemove: () => remove(index),
  }));
}
