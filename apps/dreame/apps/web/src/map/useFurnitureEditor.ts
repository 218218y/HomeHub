import { useState, useCallback } from 'react';
import type { Bounds, FurnitureItem, FurnitureChange, MapData, Point } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import type { EditableArea } from './editableAreas';

export const catalog = [
  [1, 'singleBedItem', 100, 200],
  [2, 'doubleBedItem', 160, 200],
  [3, 'armchairItem', 90, 90],
  [4, 'loveseatItem', 160, 90],
  [5, 'sofaItem', 220, 90],
  [6, 'tableItem', 150, 90],
  [7, 'nightstandItem', 50, 45],
  [9, 'toiletItem', 42, 70],
  [18, 'tvCabinetItem', 160, 45],
] as const;
export function itemName(kind: number, t: (key: TextKey) => string) {
  const spec = catalog.find(row => row[0] === kind);
  return spec ? t(spec[1]) : t('mapFurniture') + ' ' + kind;
}

function box({ center: [x, y], width: w, height: h }: FurnitureItem): Bounds {
  return [x - w / 2, y - h / 2, x + w / 2, y + h / 2];
}
export function fitBox(item: FurnitureItem, [a, b, c, d]: Bounds): FurnitureItem {
  return { ...item, center: [(a + c) / 2, (b + d) / 2], width: Math.round(c - a), height: Math.round(d - b) };
}
export function useFurnitureEditor(map: MapData | undefined, demo: boolean, t: (key: TextKey) => string) {
  const [index, setIndex] = useState(-1);
  const [draft, setDraft] = useState<FurnitureItem>();
  const [adding, setAdding] = useState<number>();
  const [removed, setRemoved] = useState(false);
  const items = map?.furnitureItems ?? [];
  const original = items[index];
  const unit = demo ? 1 : 10;
  const revision = map?.furnitureRevision ?? (demo ? 'demo' : '');
  const reset = useCallback(() => {
    setIndex(-1);
    setDraft(undefined);
    setAdding(undefined);
    setRemoved(false);
  }, []);
  function select(i: number) {
    setIndex(i);
    setDraft(items[i]);
    setAdding(undefined);
    setRemoved(false);
  }
  function add(kind: number) {
    select(-1);
    setAdding(kind);
  }
  function pick(point: Point) {
    if (removed) return;
    const spec = catalog.find(row => row[0] === adding);
    if (spec && !draft) {
      setDraft({ kind: spec[0], center: point, width: spec[2] * unit, height: spec[3] * unit, angle: 0 });
      return;
    }
    const hit = items.findLastIndex(item => {
      const [a, b, c, d] = box(item);
      return point[0] >= a && point[0] <= c && point[1] >= b && point[1] <= d;
    });
    if (hit >= 0 && !adding && !draft) select(hit);
    else if (draft) setDraft({ ...draft, center: point });
  }
  function remove() {
    if (original) setRemoved(true);
    else select(-1);
  }
  const [left, bottom, right, top] = map?.bounds ?? [0, 0, 0, 0];
  const [a, b, c, d] = draft ? box(draft) : [0, 0, 0, 0];
  const fits =
    draft &&
    a >= left &&
    b >= bottom &&
    c <= right &&
    d <= top &&
    [draft.width, draft.height].every(n => Number.isInteger(n) && n >= 10 * unit && n <= 500 * unit) &&
    draft.angle % 90 === 0;
  const changed =
    draft &&
    (!original ||
      draft.angle !== original.angle ||
      draft.width !== original.width ||
      draft.height !== original.height ||
      draft.center.some((v, i) => v !== original.center[i]));
  const change: FurnitureChange | undefined =
    removed && original
      ? { action: 'remove', index }
      : draft && fits && changed
        ? original
          ? { action: 'update', index, item: draft }
          : { action: 'add', item: draft }
        : undefined;
  const area: EditableArea | undefined =
    map && draft && !removed
      ? {
          id: 'furniture-' + index,
          kind: 'furniture',
          bounds: box(draft),
          limits: map.bounds,
          minimumSize: 10 * unit,
          label: t('moveItem'),
          removeLabel: t('deleteItem'),
          onRemove: remove,
          onChange: bounds => setDraft(fitBox(draft, bounds)),
        }
      : undefined;
  function preview(bounds?: Bounds) {
    const visible = items.slice();
    if (removed) visible.splice(index, 1);
    else if (draft) visible[original ? index : items.length] = bounds ? fitBox(draft, bounds) : draft;
    return visible;
  }
  return {
    items,
    index,
    draft,
    original,
    adding,
    removed,
    select,
    add,
    pick,
    remove,
    unit,
    fits,
    revision,
    change,
    area,
    preview,
    reset,
    size: (side: 'width' | 'height', value: number) =>
      draft && setDraft({ ...draft, [side]: Math.round(value * unit) }),
    rotate: () =>
      draft && setDraft({ ...draft, width: draft.height, height: draft.width, angle: (draft.angle + 450) % 360 }),
  };
}
