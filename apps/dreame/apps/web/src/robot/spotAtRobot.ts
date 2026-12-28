import type { Bounds } from '../../../../packages/api-contracts/index.ts';
import { validBounds } from '../cleaningZones.ts';
import type { Dashboard } from './useDashboard.ts';

/** Why there is no area around the robot to clean now. The drive window words each one. */
export type SpotRefusal = 'cleanNoPosition' | 'cleanNoMap' | 'cleanGenius' | 'cleanRestricted';

// Half of the side of the square, in millimetres. Beside a restricted area a smaller one can still fit.
const reaches = [750, 600, 450];

/** When the robot said where it is, by the clock of the engine. */
export function positionTime({ maps, snapshot }: Pick<Dashboard, 'maps' | 'snapshot'>) {
  return maps.drive.live?.robot ? (snapshot.freshness?.progressAt ?? undefined) : undefined;
}

/**
 * The area around a robot at rest. `after`: a position from before the robot last moved is not where it
 * is now. Its age alone says nothing, because a robot that stands still reports no new one.
 */
export function spotAtRobot(
  { maps, snapshot, robot }: Pick<Dashboard, 'maps' | 'snapshot' | 'robot'>,
  after: number,
): { bounds: Bounds; mode: NonNullable<Dashboard['snapshot']['mode']> } | { refused: SpotRefusal } {
  const { drive } = maps;
  const { map, current } = drive.geometry;
  if (robot.geniusActive) return { refused: 'cleanGenius' };
  if (
    !map ||
    !current ||
    maps.stale ||
    maps.active?.id !== drive.id ||
    maps.active?.revision !== drive.revision ||
    !snapshot.mode
  )
    return { refused: 'cleanNoMap' };
  const pose = drive.live?.robot;
  const at = positionTime({ maps, snapshot });
  const [left, bottom, right, top] = map.bounds;
  if (
    !pose ||
    at === undefined ||
    at <= after ||
    snapshot.freshness?.robot !== 'fresh' ||
    pose.x < left ||
    pose.x > right ||
    pose.y < bottom ||
    pose.y > top
  )
    return { refused: 'cleanNoPosition' };
  const restricted = snapshot.mode === 'sweep' ? map.noGo : [...map.noGo, ...(map.noMop ?? [])];
  for (const reach of reaches) {
    const bounds: Bounds = [
      Math.max(left, pose.x - reach),
      Math.max(bottom, pose.y - reach),
      Math.min(right, pose.x + reach),
      Math.min(top, pose.y + reach),
    ];
    if (
      validBounds(bounds) &&
      !restricted.some(([x0, y0, x1, y1]) => x0 < bounds[2] && x1 > bounds[0] && y0 < bounds[3] && y1 > bounds[1])
    )
      return { bounds, mode: snapshot.mode };
  }
  return { refused: 'cleanRestricted' };
}
