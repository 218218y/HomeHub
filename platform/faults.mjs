import { join } from 'node:path';
import { data, optional, safeId, write } from './paths.mjs';
import { isComponentId } from './runtime-contract.mts';

const file = join(data, 'operation-faults.json');
const actions = new Set([
  'dev-lighting-prepare', 'dev-lighting-release', 'dev-lighting-status',
  'cluster-shadow', 'cluster-pair', 'cluster-sign-out', 'cluster-status', 'cluster-observe', 'cluster-plan', 'cluster-power-preflight',
  'cluster-lighting-pilot',
  'status', 'support', 'lan-status', 'lan-account', 'events', 'operations', 'queue-operation', 'queue-operation-keyed', 'queue-operation-clock',
  'backups', 'transfer-create', 'transfer-apply', 'backup', 'backup-portable', 'restore', 'restore-portable', 'dreame-shortcuts',
  'shutdown', 'install', 'update', 'repair', 'start', 'stop', 'restart', 'rollback', 'migrate',
]);
const codes = new Map([
  ['SNAPSHOT_CHANGED', 'snapshotChanged'], ['SNAPSHOT_SOURCE_INVALID', 'snapshotSourceInvalid'],
  ['SNAPSHOT_CONTENT_INVALID', 'snapshotContentInvalid'],
  ['RELEASE_TRUST_FAILED', 'releaseTrustFailed'],
  ['DATA_SCHEMA_MISMATCH', 'dataSchemaMismatch'], ['BACKUP_STORAGE_UNAVAILABLE', 'backupStorageUnavailable'],
  ['EACCES', 'accessDenied'], ['EPERM', 'accessDenied'],
  ['ENOENT', 'fileMissing'], ['EBUSY', 'resourceBusy'], ['ENOSPC', 'diskFull'],
  ['ERR_SQLITE_ERROR', 'databaseFailed'], ['EIO', 'ioFailed'],
]);
const knownTarget = value => value === 'all' || isComponentId(value);
const categories = new Set(['rejected', 'operationFailed', ...codes.values()]);
const fileOperations = new Set(['open', 'stat', 'lstat', 'scandir', 'mkdir', 'copyfile', 'rename', 'unlink', 'rmdir']);
const horizon = 7 * 86400000;
const limit = 200;
let saving = Promise.resolve();

export function fault(error, action, component, id = crypto.randomUUID().replaceAll('-', '')) {
  return { id, recordedAt: new Date().toISOString(), action: actions.has(action) ? action : 'unknown',
    component: knownTarget(component) ? component : null,
    ...(fileOperations.has(error?.syscall) && { fileOperation: error.syscall }),
    code: codes.get(error?.code) ?? (error?.expose === true ? 'rejected' : 'operationFailed') };
}

export function publicFault(error, record) {
  return { error: error?.expose === true ? error.message : 'Operation failed. Consult Manage.cmd faults.',
    errorCode: record.code, errorId: record.id };
}

export async function faults(location = file) {
  const entries = await optional(location, []);
  if (!Array.isArray(entries)) throw new Error('Invalid operation faults journal');
  const cutoff = Date.now() - horizon;
  return entries.filter(entry => entry && safeId(entry.id) && Date.parse(entry.recordedAt) >= cutoff &&
    categories.has(entry.code)).slice(-limit).map(({ id, recordedAt, action, component, code, fileOperation }) => ({
    id, recordedAt, action: actions.has(action) ? action : 'unknown', component: knownTarget(component) ? component : null, code,
    ...(fileOperations.has(fileOperation) && { fileOperation }),
  }));
}

export function recordFault(record, location = file) {
  const pending = saving.then(async () => {
    const recent = await faults(location);
    await write(location, [...recent.slice(-(limit - 1)), record]);
  });
  saving = pending.catch(() => {});
  return pending;
}
