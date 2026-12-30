import type {
  MapData,
  NativeShortcutDetail,
  NativeShortcutList,
  NativeShortcutStage,
  NativeShortcutTask,
} from '../../../packages/api-contracts/index.ts';

export const nativeModes = ['sweep', 'mop', 'both', 'sweepThenMop'] as const;
export const nativePowers = ['quiet', 'standard', 'strong', 'turbo'] as const;
export const nativeRoutes = ['standard', 'intensive', 'slow', 'quick'] as const;

export const defaultNativeRoom = (roomId: number): NativeShortcutTask => ({
  roomId,
  mode: 'sweep',
  suction: 'standard',
  passes: 1,
  wetness: null,
  route: null,
});

// An empty string is a UI-only mixed-value sentinel. Never serialize it.
export function commonNativeValue<K extends keyof NativeShortcutTask>(
  rooms: readonly NativeShortcutTask[],
  field: K,
): NativeShortcutTask[K] | '' {
  const first = rooms[0];
  return first && rooms.every(room => room[field] === first[field]) ? first[field] : '';
}

export function changeNativeMode(room: NativeShortcutTask, mode: NativeShortcutTask['mode']): NativeShortcutTask {
  if (room.mode === mode) return room;
  return {
    ...room,
    mode,
    wetness: mode === 'sweep' ? null : (room.wetness ?? 16),
    route: mode === 'sweep' ? null : mode === 'both' ? 'standard' : (room.route ?? 'standard'),
  };
}

export function nativeRoomEncodable(room: NativeShortcutTask): boolean {
  return (
    Number.isInteger(room.roomId) &&
    (room.roomId === -1 || room.roomId >= 1) &&
    room.roomId <= 63 &&
    nativeModes.includes(room.mode) &&
    nativePowers.includes(room.suction) &&
    Number.isInteger(room.passes) &&
    room.passes >= 1 &&
    room.passes <= 3 &&
    (room.mode === 'sweep'
      ? room.wetness === null && room.route === null
      : room.wetness !== null &&
        Number.isInteger(room.wetness) &&
        room.wetness >= 1 &&
        room.wetness <= 32 &&
        room.route !== null &&
        nativeRoutes.includes(room.route) &&
        (room.mode !== 'both' || room.route === 'standard'))
  );
}

// Retain room order and all existing settings. A newly selected room inherits
// settings only when all selected rooms have the same encodable configuration.
export function appendNativeRooms(rooms: NativeShortcutTask[], roomIds: readonly number[]): NativeShortcutTask[] {
  const first = rooms[0];
  const shared =
    first &&
    nativeRoomEncodable(first) &&
    (['mode', 'passes', 'suction', 'wetness', 'route'] as const).every(field => commonNativeValue(rooms, field) !== '')
      ? first
      : undefined;
  const seen = new Set(rooms.map(room => room.roomId));
  const result = [...rooms];
  for (const roomId of roomIds) {
    if (seen.has(roomId)) continue;
    seen.add(roomId);
    result.push(shared ? { ...shared, roomId } : defaultNativeRoom(roomId));
  }
  return result;
}

// Source indices are unique identities for lossless preservation in Rust.
// A duplicate is a new canonical stage, never another reference to the source.
export function duplicateNativeStage(stage: NativeShortcutStage): NativeShortcutStage {
  return { rooms: stage.rooms.map(room => ({ ...room })) };
}

export function sameNativeRoom(a: NativeShortcutTask, b: NativeShortcutTask): boolean {
  return (
    a.roomId === b.roomId &&
    a.mode === b.mode &&
    a.passes === b.passes &&
    a.suction === b.suction &&
    a.wetness === b.wetness &&
    a.route === b.route
  );
}

export function sameNativeStages(a: NativeShortcutStage[], b: NativeShortcutStage[]): boolean {
  return (
    a.length === b.length &&
    a.every((stage, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        stage.source === other.source &&
        stage.rooms.length === other.rooms.length &&
        stage.rooms.every((room, j) => {
          const match = other.rooms[j];
          return match !== undefined && sameNativeRoom(room, match);
        })
      );
    })
  );
}

export function nativeStagesValid(
  stages: NativeShortcutStage[],
  originals: NativeShortcutStage[],
  roomIds: readonly number[],
): boolean {
  const sources = new Set<number>();
  return (
    stages.length >= 1 &&
    stages.length <= 6 &&
    stages.every(stage => {
      const original = stage.source === undefined ? undefined : originals.find(item => item.source === stage.source);
      if (stage.source !== undefined) {
        if (!original || sources.has(stage.source)) return false;
        sources.add(stage.source);
      }
      return (
        stage.rooms.length >= 1 &&
        stage.rooms.length <= 63 &&
        new Set(stage.rooms.map(room => room.roomId)).size === stage.rooms.length &&
        stage.rooms.every(
          room =>
            (room.roomId === -1
              ? stage.rooms.length === 1 && original?.rooms.length === 1 && original.rooms[0]?.roomId === -1
              : roomIds.includes(room.roomId)) &&
            (nativeRoomEncodable(room) || original?.rooms.some(old => sameNativeRoom(room, old))),
        )
      );
    })
  );
}

export type NativeDraft = {
  kind: 'create' | 'content' | 'rename';
  name: string;
  mapId: string;
  mapRevision: string;
  catalogueRevision?: string;
  detail?: NativeShortcutDetail;
  stages: NativeShortcutStage[];
};

export function shortcutDraft(
  kind: NativeDraft['kind'],
  map: MapData,
  catalogue: NativeShortcutList,
  detail?: NativeShortcutDetail,
): NativeDraft {
  return {
    kind,
    name: kind === 'create' ? '' : (detail?.shortcut.name ?? ''),
    mapId: map.id,
    mapRevision: map.revision ?? '',
    catalogueRevision: catalogue.catalogueRevision,
    detail,
    stages:
      kind === 'create'
        ? [{ rooms: [] }]
        : (detail?.tasks ?? []).map((rooms, source) => ({ source, rooms: rooms.map(room => ({ ...room })) })),
  };
}
