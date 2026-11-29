import { stateId } from './component-state.mts';
import { isComponentId } from './runtime-contract.mts';
import { versionOk } from './schema-contract.mts';
import type { ComponentId } from './runtime-contract.mts';
import type { ComponentState } from './component-state.mts';

type BackupComponent = {
  id: ComponentId;
  buildId: string;
  dataSchema?: number;
  desired?: ComponentState['desired'];
};
export type BackupManifest = {
  id: string;
  format: 1 | 2;
  createdAt: string;
  apps: BackupComponent[];
  automatic?: boolean;
};

function component(value: unknown): value is BackupComponent {
  return value !== null && typeof value === 'object' && 'id' in value && isComponentId(value.id) &&
    'buildId' in value && stateId(value.buildId) &&
    (!('dataSchema' in value) || versionOk(value.dataSchema)) &&
    (!('desired' in value) || value.desired === 'running' || value.desired === 'stopped');
}

export function isBackupManifest(value: unknown, id: string): value is BackupManifest {
  if (value === null || typeof value !== 'object' || !('id' in value) || value.id !== id || !stateId(id) ||
      !('format' in value) || (value.format !== 1 && value.format !== 2) ||
      !('createdAt' in value) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      ('automatic' in value && typeof value.automatic !== 'boolean') ||
      !('apps' in value) || !Array.isArray(value.apps) || !value.apps.length || !value.apps.every(component)) return false;
  return new Set(value.apps.map(app => app.id)).size === value.apps.length;
}
