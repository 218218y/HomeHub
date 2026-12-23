import { maxCleaningZones } from '../../../packages/api-contracts/index.ts';
import type { Bounds, Command } from '../../../packages/api-contracts/index.ts';

export function validBounds(bounds: Bounds): boolean {
  return (
    bounds.every(value => Number.isFinite(value) && Math.abs(value) < 100_000) &&
    bounds[0] < bounds[2] &&
    bounds[1] < bounds[3]
  );
}

export function appendCleaningZone(current: Bounds[], bounds: Bounds): Bounds[] {
  if (
    !validBounds(bounds) ||
    current.length >= maxCleaningZones ||
    current.some(zone => zone.every((value, index) => value === bounds[index]))
  )
    return current;
  return [...current, bounds];
}

// Replace exactly one selected area; preserve order and the other rectangles.
// The expected geometry prevents an obsolete pointer gesture from editing a
// different area after selection state changed.
export function replaceCleaningZone(current: Bounds[], index: number, expected: Bounds, next: Bounds): Bounds[] {
  if (
    !current[index] ||
    !current[index].every((value, i) => value === expected[i]) ||
    !validBounds(next) ||
    current.some((zone, i) => i !== index && zone.every((value, j) => value === next[j])) ||
    expected.every((value, i) => value === next[i])
  )
    return current;
  return current.map((zone, i) => (i === index ? next : zone));
}

export function cleaningZoneCommand(
  zones: Bounds[],
  mapId: string,
  revision: string,
  passes?: number,
): Extract<Command, { kind: 'zone' }> {
  // Keep single-zone requests compatible with previously installed bridges.
  const [zone] = zones;
  return { kind: 'zone', mapId, revision, passes, ...(zone && zones.length === 1 ? { zone } : { zones }) };
}
