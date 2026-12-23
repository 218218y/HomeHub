import type { Bounds, LivingKitchenCalibration, MapData } from '../../../packages/api-contracts/index.ts';
import { validBounds } from './cleaningZones.ts';

export function containsExclusion([left, bottom, right, top]: Bounds, [x0, y0, x1, y1]: Bounds) {
  return left <= x0 && bottom <= y0 && right >= x1 && top >= y1;
}

export function restrictionAdded(before: MapData, after: MapData, expected: Bounds) {
  if (before.id !== after.id || before.revision === after.revision || after.noGo.length !== before.noGo.length + 1)
    return false;
  const floor = (map: MapData) => [
    map.bounds,
    map.gridSize,
    map.rotation,
    map.rooms,
    map.shapes,
    map.noMop ?? [],
    map.walls,
    map.carpet,
  ];
  const shapeKey = (bounds: Bounds) => JSON.stringify(bounds);
  return (
    JSON.stringify(floor(before)) === JSON.stringify(floor(after)) &&
    [...before.noGo, expected].map(shapeKey).sort().join('|') === after.noGo.map(shapeKey).sort().join('|')
  );
}

export function livingKitchenCalibration(
  map: MapData,
  tableExclusion: Bounds | undefined,
  marginMm: number,
  mopPasses: 1 | 2,
  roomIds: number[],
): LivingKitchenCalibration | undefined {
  if (
    !map.id ||
    !map.revision ||
    !tableExclusion ||
    !validBounds(tableExclusion) ||
    !Number.isInteger(marginMm) ||
    marginMm < 0 ||
    marginMm > 65535 ||
    !(
      roomIds.length > 0 &&
      roomIds.length <= 63 &&
      new Set(roomIds).size === roomIds.length &&
      roomIds.every(id => Number.isInteger(id) && id > 0 && id <= 63 && map.rooms.some(room => room.id === id))
    ) ||
    ![1, 2].includes(mopPasses)
  )
    return;
  const [x0, y0, x1, y1] = tableExclusion;
  const [left, bottom, right, top] = map.bounds;
  if (x0 - marginMm < left || y0 - marginMm < bottom || x1 + marginMm > right || y1 + marginMm > top) return;
  return { revision: map.revision, roomIds: [...roomIds], tableExclusion: [...tableExclusion], marginMm, mopPasses };
}
