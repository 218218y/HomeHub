import { nativeShortcutCanStart } from './nativeShortcutObservation.ts';
import type { Bounds, Command, Mode, NativeShortcutDetail } from '../../../packages/api-contracts/index.ts';

import { cleaningZoneCommand } from './cleaningZones.ts';

export type PassCount = 1 | 2 | 3;
export type PassStage = { mode: 'sweep' | 'mop' | 'both'; passes: PassCount };
export type PassScope = 'all' | 'rooms' | 'zone';
export function passCount(value: number): value is PassCount {
  return Number.isInteger(value) && value >= 1 && value <= 3;
}

// Do not silently change combined cleaning into sequential cleaning. A combined
// pass counts once for each operation; only the requested remainder is added.
export function independentStages(mode: Mode | undefined, sweep: PassCount, mop: PassCount): PassStage[] {
  if (!passCount(sweep) || !passCount(mop)) return [];
  if (mode === 'sweepThenMop') return [{ mode: 'sweep', passes: sweep }, { mode: 'mop', passes: mop }];
  if (mode !== 'both') return [];
  const shared = Math.min(sweep, mop) as PassCount;
  const remainder = Math.abs(sweep - mop);
  return [{ mode: 'both', passes: shared }, ...(passCount(remainder)
    ? [{ mode: sweep > mop ? 'sweep' as const : 'mop' as const, passes: remainder }] : [])];
}

// The qualified native decoder knows only ordered room tasks. Whole-home
// cleaning is not equivalent to selecting all mapped rooms; zones are not rooms.
// A native shortcut uses its OWN stored cleaning levels, reviewed before start.
export function matchingNativePassCommand(detail: NativeShortcutDetail, target: {
  scope: PassScope; mapId: string; mapRevision: string; rooms: readonly number[]; stages: readonly PassStage[];
}): Extract<Command, { kind: 'startNativeShortcut' }> | undefined {
  if (target.scope !== 'rooms' || !target.mapId || !target.mapRevision || !detail.revision ||
      !nativeShortcutCanStart(detail) || detail.shortcut.activity !== 'idle' || detail.mapId !== target.mapId ||
      !target.rooms.length || new Set(target.rooms).size !== target.rooms.length ||
      target.rooms.some(id => !Number.isInteger(id) || id <= 0) || !target.stages.length ||
      detail.tasks?.length !== target.stages.length) return;
  if (!target.stages.every((stage, i) => {
    const tasks = detail.tasks![i];
    return passCount(stage.passes) && tasks.length === target.rooms.length &&
      tasks.every((task, j) => task.roomId === target.rooms[j] && task.mode === stage.mode && task.passes === stage.passes);
  })) return;
  // Rust reads the shortcut contents and map again and checks their revisions
  // immediately before dispatch. No client-side sequence of robot commands.
  return { kind: 'startNativeShortcut', shortcutId: detail.shortcut.id, revision: detail.revision,
    mapId: target.mapId, mapRevision: target.mapRevision };
}

// Existing native room/zone commands support a single shared pass count.
// A sequential 2+2 request cannot be assumed to mean sweep twice THEN mop
// twice on every firmware, so use the known direct path only for one sequence.
export function directIndependentCommand(target: {
  scope: PassScope; mode?: Mode; sweep: PassCount; mop: PassCount; mapId: string; mapRevision: string;
  rooms: number[]; zones: Bounds[]; customized?: boolean | null; geniusActive: boolean;
}): Command | undefined {
  const { scope, mode, sweep, mop, mapId, mapRevision, rooms, zones } = target;
  if (target.geniusActive || !mapId || !mapRevision || !passCount(sweep) || sweep !== mop ||
      !(mode === 'both' || (mode === 'sweepThenMop' && sweep === 1))) return;
  if (scope === 'rooms' && target.customized === false && rooms.length && new Set(rooms).size === rooms.length &&
      rooms.every(id => Number.isInteger(id) && id > 0)) return { kind: 'rooms', mapId, revision: mapRevision, rooms, passes: sweep, expectedMode: mode };
  if (scope === 'zone' && zones.length) return { ...cleaningZoneCommand(zones, mapId, mapRevision, sweep), expectedMode: mode };
}
