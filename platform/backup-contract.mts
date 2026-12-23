import { stateId } from './component-state.mts';
import { isComponentId } from './runtime-contract.mts';
import { versionOk } from './schema-contract.mts';
import type { ComponentId } from './runtime-contract.mts';
import type { ComponentState } from './component-state.mts';

export const transferComponents: readonly string[] = Object.freeze([
  'camera',
  'dreame',
  'climate',
  'lighting',
  'switcher',
  'aircare',
]);

type BackupComponent = {
  id: ComponentId;
  buildId: string;
  dataSchema?: number;
  desired?: ComponentState['desired'];
};
export type BackupManifest = {
  id: string;
  format: 1 | 2 | 3;
  credentialState?: 'local' | 'portable';
  createdAt: string;
  apps: BackupComponent[];
  automatic?: boolean;
};

function component(value: unknown): value is BackupComponent {
  return (
    value !== null &&
    typeof value === 'object' &&
    'id' in value &&
    isComponentId(value.id) &&
    'buildId' in value &&
    stateId(value.buildId) &&
    (!('dataSchema' in value) || versionOk(value.dataSchema)) &&
    (!('desired' in value) || value.desired === 'running' || value.desired === 'stopped')
  );
}

export function isBackupManifest(value: unknown, id: string): value is BackupManifest {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('id' in value) ||
    value.id !== id ||
    !stateId(id) ||
    !('format' in value) ||
    (value.format !== 1 && value.format !== 2 && value.format !== 3) ||
    !('createdAt' in value) ||
    typeof value.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    ('automatic' in value && typeof value.automatic !== 'boolean') ||
    !('apps' in value) ||
    !Array.isArray(value.apps) ||
    !value.apps.length ||
    !value.apps.every(component)
  )
    return false;
  if (value.format === 3) {
    if (
      !('credentialState' in value) ||
      (value.credentialState !== 'local' && value.credentialState !== 'portable') ||
      'automatic' in value ||
      value.apps.some(
        app => !transferComponents.includes(app.id) || app.dataSchema === undefined || app.desired !== 'stopped',
      )
    )
      return false;
  } else if ('credentialState' in value) return false;
  return new Set(value.apps.map(app => app.id)).size === value.apps.length;
}
