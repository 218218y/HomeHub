import { stateId } from './component-state.mts';
import { versionOk } from './schema-contract.mts';

export interface ReleaseIdentity {
  buildId: string;
  version: string;
  apiVersion: 1;
  commit?: string | null;
  dirty?: boolean;
  builtAt?: string;
  dataSchema?: number;
  gracefulStop?: 1;
  offlinePreflight?: 1;
  /** The Dreame engine keeps unresolved voice pack requests on disk and honours them. */
  voiceHold?: 1;
  /** Read, not validated here: a release is routable only on the exact value 1. */
  gatewayPath?: unknown;
}

export function isReleaseIdentity(value: unknown): value is ReleaseIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (
    'buildId' in value &&
    stateId(value.buildId) &&
    'apiVersion' in value &&
    value.apiVersion === 1 &&
    'version' in value &&
    typeof value.version === 'string' &&
    /^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(value.version) &&
    (!('commit' in value) || value.commit === null || typeof value.commit === 'string') &&
    (!('dirty' in value) || typeof value.dirty === 'boolean') &&
    (!('builtAt' in value) || typeof value.builtAt === 'string') &&
    (!('dataSchema' in value) || versionOk(value.dataSchema)) &&
    (!('gracefulStop' in value) || value.gracefulStop === 1) &&
    (!('offlinePreflight' in value) || value.offlinePreflight === 1) &&
    (!('voiceHold' in value) || value.voiceHold === 1)
  );
}
