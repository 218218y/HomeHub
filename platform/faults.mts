import { join } from 'node:path';
import { data, optional, safeId, write } from './paths.mts';
import { isComponentId } from './runtime-contract.mts';
import { isCommand } from './supervisor-policy.mts';

const file = join(data, 'operation-faults.json');
const codes = new Map([
  ['SNAPSHOT_CHANGED', 'snapshotChanged'],
  ['SNAPSHOT_SOURCE_INVALID', 'snapshotSourceInvalid'],
  ['SNAPSHOT_CONTENT_INVALID', 'snapshotContentInvalid'],
  ['RELEASE_TRUST_FAILED', 'releaseTrustFailed'],
  ['RPC_RESPONSE_UNAVAILABLE', 'responseUnavailable'],
  ['DATA_SCHEMA_MISMATCH', 'dataSchemaMismatch'],
  ['BACKUP_STORAGE_UNAVAILABLE', 'backupStorageUnavailable'],
  ['STEP_UNFINISHED', 'stepUnfinished'],
  ['EACCES', 'accessDenied'],
  ['EPERM', 'accessDenied'],
  ['ENOENT', 'fileMissing'],
  ['EBUSY', 'resourceBusy'],
  ['ENOSPC', 'diskFull'],
  ['ERR_SQLITE_ERROR', 'databaseFailed'],
  ['EIO', 'ioFailed'],
]);
const knownTarget = (value: unknown): boolean => value === 'all' || isComponentId(value);
const categories = new Set([
  'rejected',
  'operationFailed',
  'timedOut',
  'connectionFailed',
  'serviceFailed',
  'serviceRefused',
  ...codes.values(),
]);
const fileOperations = new Set(['open', 'stat', 'lstat', 'scandir', 'mkdir', 'copyfile', 'rename', 'unlink', 'rmdir']);
const horizon = 7 * 86400000;
const limit = 200;
let saving = Promise.resolve();

function field(value: unknown, key: string): unknown {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? Reflect.get(value, key)
    : undefined;
}

/** What a request to a service or to the cloud ended with. */
function requestFailure(error: unknown) {
  if (field(error, 'name') === 'TimeoutError') return 'timedOut';
  const status = field(error, 'status');
  if (typeof status === 'number')
    return status >= 500 ? 'serviceFailed' : status === 401 || status === 403 ? 'accessDenied' : 'serviceRefused';
  return error instanceof TypeError && error.message === 'fetch failed' ? 'connectionFailed' : undefined;
}

/** The code alone, for the event journal. */
export function faultCode(error: unknown): string {
  const code = field(error, 'code');
  const known = typeof code === 'string' ? codes.get(code) : undefined;
  if (known) return known;
  if (field(error, 'expose') !== true) return requestFailure(error) ?? 'operationFailed';
  // A refusal can stand for a failure whose own message must not be shown.
  const cause = field(error, 'cause');
  return cause === undefined ? 'rejected' : faultCode(cause);
}

export function fault(
  error: unknown,
  action: unknown,
  component: unknown,
  id = crypto.randomUUID().replaceAll('-', ''),
) {
  const syscall = field(error, 'syscall');
  return {
    id,
    recordedAt: new Date().toISOString(),
    action: isCommand(action) ? action : 'unknown',
    component: knownTarget(component) ? component : null,
    ...(typeof syscall === 'string' && fileOperations.has(syscall) && { fileOperation: syscall }),
    code: faultCode(error),
  };
}

export function publicFault(error: unknown, record: { code: string; id: string }) {
  const message = field(error, 'message');
  return {
    error:
      field(error, 'expose') === true && typeof message === 'string'
        ? message
        : 'Operation failed. Consult Manage.cmd faults.',
    errorCode: record.code,
    errorId: record.id,
  };
}

export async function faults(location = file) {
  const entries = await optional(location, []);
  if (!Array.isArray(entries)) throw new Error('Invalid operation faults journal');
  const cutoff = Date.now() - horizon;
  return entries
    .filter(entry => entry && safeId(entry.id) && Date.parse(entry.recordedAt) >= cutoff && categories.has(entry.code))
    .slice(-limit)
    .map(({ id, recordedAt, action, component, code, fileOperation }) => ({
      id,
      recordedAt,
      action: isCommand(action) ? action : 'unknown',
      component: knownTarget(component) ? component : null,
      code,
      ...(fileOperations.has(fileOperation) && { fileOperation }),
    }));
}

export function recordFault(record: object, location = file) {
  const pending = saving.then(async () => {
    const recent = await faults(location);
    await write(location, [...recent.slice(-(limit - 1)), record]);
  });
  saving = pending.catch(() => {});
  return pending;
}
