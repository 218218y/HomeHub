import { stateId } from './component-state.mts';

interface ReleaseIdentity {
  buildId: string;
  version: string;
  apiVersion: 1;
  commit?: string | null;
  dirty?: boolean;
  builtAt?: string;
}

export function isReleaseIdentity(value: unknown): value is ReleaseIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'buildId' in value && stateId(value.buildId) &&
    'apiVersion' in value && value.apiVersion === 1 &&
    'version' in value && typeof value.version === 'string' &&
    /^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(value.version) &&
    (!('commit' in value) || value.commit === null || typeof value.commit === 'string') &&
    (!('dirty' in value) || typeof value.dirty === 'boolean') &&
    (!('builtAt' in value) || typeof value.builtAt === 'string');
}
