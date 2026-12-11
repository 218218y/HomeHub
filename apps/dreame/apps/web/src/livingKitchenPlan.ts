import type { Bounds, LivingKitchenCalibration, MapData } from '../../../packages/api-contracts/index.ts';
import { livingKitchenRooms } from '../../../packages/api-contracts/index.ts';
import { validBounds } from './cleaningZones.ts';

export function livingKitchenCalibration(map: MapData, tableExclusion: Bounds | undefined,
  marginMm: number, mopPasses: 1 | 2): LivingKitchenCalibration | undefined {
  if (!map.id || !map.revision || !tableExclusion || !validBounds(tableExclusion) ||
    !Number.isInteger(marginMm) || marginMm < 0 || marginMm > 65535 ||
    !livingKitchenRooms.every(id => map.rooms.some(room => room.id === id))) return;
  const [x0, y0, x1, y1] = tableExclusion;
  const [left, bottom, right, top] = map.bounds;
  if (x0 - marginMm < left || y0 - marginMm < bottom || x1 + marginMm > right || y1 + marginMm > top) return;
  return { revision: map.revision, roomIds: [...livingKitchenRooms], tableExclusion: [...tableExclusion], marginMm, mopPasses };
}
