export interface VersionPointer {
  readonly buildId: string;
  readonly generation: string;
}

export interface ComponentState {
  readonly active: VersionPointer;
  readonly previous: VersionPointer | null;
  readonly desired: 'running' | 'stopped';
}

export const stateId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export function isVersionPointer(value: unknown): value is VersionPointer {
  return (
    typeof value === 'object' &&
    value !== null &&
    'buildId' in value &&
    stateId(value.buildId) &&
    'generation' in value &&
    stateId(value.generation)
  );
}

export function isComponentState(value: unknown): value is ComponentState | null {
  return (
    value === null ||
    (typeof value === 'object' &&
      'active' in value &&
      isVersionPointer(value.active) &&
      'previous' in value &&
      (value.previous === null || isVersionPointer(value.previous)) &&
      'desired' in value &&
      (value.desired === 'running' || value.desired === 'stopped'))
  );
}

export function sameVersion(
  left: VersionPointer | null | undefined,
  right: VersionPointer | null | undefined,
): boolean {
  return left?.buildId === right?.buildId && left?.generation === right?.generation;
}
