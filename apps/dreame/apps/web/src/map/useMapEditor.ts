import { useEffect, useState } from 'react';
import type {
  FloorLayer,
  Bounds,
  MapData,
  MapEdit,
  Receipt,
  RestrictionKind,
} from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { useFurnitureEditor } from './useFurnitureEditor';
import { localizedRoom } from './roomNames';

export type CanvasEdit = Exclude<MapEdit, { kind: 'roomProfile' }>;
export type EditTool = CanvasEdit['kind'];

type Input = {
  map?: MapData;
  /** Identifies the map of one robot; a draft edit never moves to another. */
  mapKey: string;
  demo: boolean;
  canSave: boolean;
  saveEdit: (edit: MapEdit) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
};

function restrictionsOf(map: MapData) {
  const kinds: [RestrictionKind, readonly (readonly [number, number, number, number])[]][] = [
    ['noGo', map.noGo],
    ['noMop', map.noMop ?? []],
    ['wall', map.walls],
  ];
  return kinds.flatMap(([kind, items]) => items.map((points, index) => ({ kind, index, points })));
}

/** One edit of the saved map: chosen, drawn, confirmed, and then sent. */
export function useMapEditor({ map, mapKey, demo, canSave, saveEdit, t }: Input) {
  const furniture = useFurnitureEditor(map, demo, t);
  const resetFurniture = furniture.reset;
  const [tool, setTool] = useState<EditTool>();
  const [room, setRoom] = useState(0);
  const [otherRoom, setOtherRoom] = useState(0);
  const [name, setName] = useState('');
  const [removeIndex, setRemoveIndex] = useState(-1);
  const [layer, setLayer] = useState<FloorLayer>('savedCarpet');
  const [angle, setAngle] = useState(0);
  const [removing, setRemoving] = useState(false);
  const layerItems = layer === 'ramps' ? (map?.ramps?.map(r => r.bounds) ?? []) : (map?.[layer] ?? []);
  const layerLine = layer === 'thresholds' || layer === 'impassableThresholds';
  const [mark, setMark] = useState<Bounds>();
  const [confirm, setConfirm] = useState<CanvasEdit>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    resetFurniture();
    setTool(undefined);
    setConfirm(undefined);
    setMark(undefined);
    setRoom(0);
    setOtherRoom(0);
    setName('');
    setRemoveIndex(-1);
  }, [mapKey, map?.layerRevision, map?.revision, map?.furnitureRevision, resetFurniture]);

  const neighbours =
    map?.rooms.filter(
      other => other.id !== room && map.rooms.some(base => base.id === room && base.neighbours?.includes(other.id)),
    ) ?? [];
  const restrictions = map && tool === 'removeRestriction' ? restrictionsOf(map) : [];
  const removal = restrictions[removeIndex];

  function draftEdit(): CanvasEdit | undefined {
    switch (tool) {
      case 'floorLayer': {
        if (!map?.layerRevision) return undefined;
        const base = { kind: tool, layerRevision: map.layerRevision } as const;
        if (removing)
          return layerItems[removeIndex]
            ? { ...base, change: { action: 'remove', layer, index: removeIndex } }
            : undefined;
        return (
          mark && { ...base, change: { action: 'add', layer, points: mark, ...(layer === 'ramps' ? { angle } : {}) } }
        );
      }
      case 'furniture':
        return furniture.revision && furniture.change
          ? { kind: tool, furnitureRevision: furniture.revision, change: furniture.change }
          : undefined;
      case 'renameRoom':
        return room && name.trim() ? { kind: tool, roomId: room, name: name.trim() } : undefined;
      case 'removeRestriction':
        return removal && { kind: tool, restriction: removal.kind, index: removal.index };
      case 'mergeRooms':
        return room && otherRoom ? { kind: tool, roomId: room, otherRoomId: otherRoom } : undefined;
      case 'splitRoom':
        return room && mark ? { kind: tool, roomId: room, points: mark } : undefined;
      case 'wall':
        return mark && { kind: tool, points: mark };
      case 'noGo':
      case 'noMop':
        return mark && { kind: tool, bounds: mark };
      default:
        return undefined;
    }
  }
  function chooseRoom(id: number) {
    const chosen = map?.rooms.find(item => item.id === id);
    setRoom(chosen?.id ?? 0);
    setOtherRoom(0);
    setMark(undefined);
    setName(chosen ? localizedRoom(chosen, demo, t) : '');
  }
  function selectTool(next?: EditTool) {
    furniture.reset();
    setTool(next);
    setRemoving(false);
    setAngle(0);
    setMark(undefined);
    setRoom(0);
    setOtherRoom(0);
    setName('');
    setRemoveIndex(-1);
    setConfirm(undefined);
  }
  return {
    furniture,
    layer,
    angle,
    setAngle,
    removing,
    layerItems,
    layerLine,
    selectLayer(next: FloorLayer, remove: boolean) {
      setMark(undefined);
      setConfirm(undefined);
      setRemoveIndex(-1);
      setLayer(next);
      setRemoving(remove);
      setAngle(0);
    },
    tool,
    room,
    otherRoom,
    name,
    removeIndex,
    mark,
    confirm,
    saving,
    neighbours,
    restrictions,
    removal,
    /** The robot itself divides and joins rooms, so it needs its own grid. */
    topological: !demo && Boolean(map?.gridSize) && Boolean(map?.rooms.length),
    ready: draftEdit() !== undefined,
    /** This tool draws a line or a rectangle on the map. */
    draws:
      (tool === 'floorLayer' && !removing) ||
      tool === 'wall' ||
      tool === 'noGo' ||
      tool === 'noMop' ||
      (tool === 'splitRoom' && room > 0),
    drawsLine: (tool === 'floorLayer' && layerLine) || tool === 'wall' || tool === 'splitRoom',
    selectTool,
    chooseRoom,
    setOtherRoom,
    setName,
    setRemoveIndex,
    setMark,
    /** Answers whether the present tool used the tap. */
    tapRoom(id: number) {
      if (tool === 'renameRoom' || tool === 'splitRoom') chooseRoom(id);
      else if (tool === 'mergeRooms') {
        if (room && neighbours.some(other => other.id === id)) setOtherRoom(id);
        else chooseRoom(id);
      } else return false;
      return true;
    },
    ask() {
      const edit = draftEdit();
      if (edit) setConfirm(edit);
    },
    closeConfirm: () => setConfirm(undefined),
    async save() {
      if (!confirm || !canSave || saving) return;
      setSaving(true);
      try {
        if ((await saveEdit(confirm))?.status === 'verified') selectTool();
        else setConfirm(undefined);
      } finally {
        setSaving(false);
      }
    },
  };
}

export type MapEditorState = ReturnType<typeof useMapEditor>;
