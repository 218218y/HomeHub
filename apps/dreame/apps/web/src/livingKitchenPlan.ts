import type { Bounds, MapData } from '../../../packages/api-contracts/index.ts';
import { validBounds } from './cleaningZones.ts';

export type MopPasses = 1 | 2;
export type LivingKitchenDraft = {
  kind: 'livingKitchenWithoutTable';
  status: 'requiresQualification';
  deviceId: string;
  mapId: string;
  revision: string;
  roomIds: [1, 5];
  tableExclusion: Bounds;
  stages: [{ mode: 'sweep'; passes: 1 }, { mode: 'mop'; passes: MopPasses; route: 'slow' }];
};

/** Non-executable intent. Never converts a screenshot into world coordinates,
 * never edits restrictions, and never emits a robot command. The engine must
 * qualify coverage and stage completion before enabling this program. */
export function draftLivingKitchenPlan(deviceId: string, map: MapData, tableExclusion: Bounds,
  mopPasses: MopPasses): LivingKitchenDraft {
  if (!deviceId || deviceId === 'demo' || !map.id || !map.revision ||
    ![1, 5].every(id => map.rooms.some(room => room.id === id))) throw new Error('live map calibration required');
  if (!validBounds(tableExclusion) || !validBounds(map.bounds) ||
    tableExclusion[0] < map.bounds[0] || tableExclusion[1] < map.bounds[1] ||
    tableExclusion[2] > map.bounds[2] || tableExclusion[3] > map.bounds[3]) throw new Error('invalid table exclusion');
  if (mopPasses !== 1 && mopPasses !== 2) throw new Error('invalid mop passes');
  return { kind: 'livingKitchenWithoutTable', status: 'requiresQualification', deviceId, mapId: map.id,
    revision: map.revision, roomIds: [1, 5], tableExclusion: [...tableExclusion],
    stages: [{ mode: 'sweep', passes: 1 }, { mode: 'mop', passes: mopPasses, route: 'slow' }] };
}
