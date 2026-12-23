import type {
  Command,
  MapData,
  NativeShortcutDetail,
  NativeShortcutList,
} from '../../../packages/api-contracts/index.ts';

// The catalogue and detail endpoints are separate reads. A rename, removal or
// activity change between them is not a coherent observation of the shortcut.
export function nativeShortcutObservationMatches(
  catalogue: NativeShortcutList | undefined,
  detail: NativeShortcutDetail | undefined,
  selected: number | undefined,
): boolean {
  if (catalogue?.status !== 'online' || !detail || selected === undefined || detail.shortcut.id !== selected)
    return false;
  const entry = catalogue.shortcuts.find(item => item.id === selected);
  return !!entry && entry.name === detail.shortcut.name && entry.activity === detail.shortcut.activity;
}

export function nativeShortcutCanStart(detail: NativeShortcutDetail): boolean {
  return (detail.startSupported ?? detail.trialStart) === true;
}

export function nativeShortcutReady(
  catalogue: NativeShortcutList | undefined,
  detail: NativeShortcutDetail | undefined,
  selected: number | undefined,
): boolean {
  return (
    !!catalogue &&
    !catalogue.startBlocked &&
    !!detail &&
    nativeShortcutObservationMatches(catalogue, detail, selected) &&
    catalogue.shortcuts.every(item => item.activity === 'idle') &&
    nativeShortcutCanStart(detail) &&
    !!detail.tasks?.length
  );
}

export function nativeShortcutStartCommand(
  catalogue: NativeShortcutList | undefined,
  detail: NativeShortcutDetail | undefined,
  selected: number | undefined,
  map: MapData | undefined,
): Extract<Command, { kind: 'startNativeShortcut' }> | undefined {
  if (!detail || !map?.revision || map.id !== detail.mapId || !nativeShortcutReady(catalogue, detail, selected)) return;
  return {
    kind: 'startNativeShortcut',
    shortcutId: detail.shortcut.id,
    revision: detail.revision,
    mapId: map.id,
    mapRevision: map.revision,
  };
}
