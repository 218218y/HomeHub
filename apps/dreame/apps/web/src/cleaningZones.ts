import { maxCleaningZones } from '../../../packages/api-contracts/index.ts';
import type { Bounds, Command } from '../../../packages/api-contracts/index.ts';

export function validBounds(bounds: Bounds): boolean {
  return bounds.every(value => Number.isFinite(value) && Math.abs(value) < 100_000)
    && bounds[0] < bounds[2] && bounds[1] < bounds[3];
}

export function appendCleaningZone(current: Bounds[], bounds: Bounds): Bounds[] {
  if (!validBounds(bounds) || current.length >= maxCleaningZones ||
    current.some(zone => zone.every((value, index) => value === bounds[index]))) return current;
  return [...current, bounds];
}

export function cleaningZoneCommand(zones: Bounds[], mapId: string, revision: string, passes?: number): Extract<Command, { kind: 'zone' }> {
  // Keep single-zone requests compatible with previously installed bridges.
  return { kind: 'zone', mapId, revision, passes,
    ...(zones.length === 1 ? { zone: zones[0] } : { zones }) };
}
