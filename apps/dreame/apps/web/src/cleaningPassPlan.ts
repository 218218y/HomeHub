import type { Bounds, Command, Mode } from '../../../packages/api-contracts/index.ts';

import { cleaningZoneCommand } from './cleaningZones.ts';

export type PassCount = 1 | 2 | 3;
export type PassScope = 'all' | 'rooms' | 'zone';
export function passCount(value: number): value is PassCount {
  return Number.isInteger(value) && value >= 1 && value <= 3;
}

// Existing native room/zone commands support a single shared pass count.
// A sequential 2+2 request cannot be assumed to mean sweep twice THEN mop
// twice on every firmware, so use the known direct path only for one sequence.
export function directIndependentCommand(target: {
  scope: PassScope;
  mode?: Mode;
  sweep: PassCount;
  mop: PassCount;
  mapId: string;
  mapRevision: string;
  rooms: number[];
  zones: Bounds[];
  customized?: boolean | null;
  geniusActive: boolean;
}): Command | undefined {
  const { scope, mode, sweep, mop, mapId, mapRevision, rooms, zones } = target;
  if (
    target.geniusActive ||
    !mapId ||
    !mapRevision ||
    !passCount(sweep) ||
    sweep !== mop ||
    !(mode === 'both' || (mode === 'sweepThenMop' && sweep === 1))
  )
    return;
  if (
    scope === 'rooms' &&
    target.customized === false &&
    rooms.length &&
    new Set(rooms).size === rooms.length &&
    rooms.every(id => Number.isInteger(id) && id > 0)
  )
    return { kind: 'rooms', mapId, revision: mapRevision, rooms, passes: sweep, expectedMode: mode };
  if (scope === 'zone' && zones.length)
    return { ...cleaningZoneCommand(zones, mapId, mapRevision, sweep), expectedMode: mode };
}
