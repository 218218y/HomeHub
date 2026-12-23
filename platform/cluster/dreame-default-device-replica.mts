import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

// The home's default Dreame robot, shared by its computers. The engine writes
// default-device.json, this computer's latest choice, and never the projection.
// This writes default-device-cloud.json, the home's choice as the cluster holds
// it and whether the cluster has processed the local choice. The engine shows a
// local choice until then. Neither file selects a robot or sends it anything.
type Api = Pick<ControlPlane, 'origin' | 'home' | 'dreameDefaultDevice' | 'changeDreameDefaultDevice'>;
type Shared = { device: string | null; revision: number };
type Processed = { editId: string; conflict: boolean };
type Local = {
  device: string | null;
  editId: string;
  editScope: string | null;
  baseRevision: number;
  priorEdit: string | null;
};

const robot = (value: unknown): value is string | null => value === null || isUuid(value);
const revision = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= 0x7fffffff;

function shared(value: unknown): Shared | null {
  if (value === null) return null;
  const { device, revision: current } = jsonObject(value);
  if (!robot(device) || !revision(current, 1)) throw new Error('Invalid Dreame default robot');
  return { device, revision: current };
}

function localChoice(value: unknown): Local | null {
  if (value === null) return null;
  const { device, editId, editScope, baseRevision, priorEdit } = jsonObject(value);
  if (
    !robot(device) ||
    !isUuid(editId) ||
    (editScope !== null && typeof editScope !== 'string') ||
    !revision(baseRevision, 0) ||
    (priorEdit !== null && !isUuid(priorEdit))
  )
    throw new Error('Invalid local Dreame default robot');
  return { device, editId, editScope, baseRevision, priorEdit };
}

function receipt(value: unknown): Processed | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { editId, conflict } = value as Record<string, unknown>;
  return isUuid(editId) && typeof conflict === 'boolean' ? { editId, conflict } : null;
}

export async function syncDreameDefaultDevice(directory: string, api: Api) {
  const file = join(directory, 'default-device-cloud.json');
  const scope = JSON.stringify([api.origin, api.home]);
  const stored: unknown = await optional(file, null).catch(() => null);
  const previous =
    stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const acknowledged = previous.scope === scope ? receipt(previous.processed) : null;
  let value = shared(await api.dreameDefaultDevice());
  // The engine ignores a choice it cannot read, so it is not published either.
  const local = await optional(join(directory, 'default-device.json'), null)
    .then(localChoice, () => null)
    .catch(() => null);
  let processed: Processed | null = null;
  if (local && acknowledged?.editId === local.editId) {
    processed = acknowledged;
  } else if (local && (local.editScope === null || local.editScope === scope)) {
    const result = jsonObject(
      await api.changeDreameDefaultDevice(local.device, local.baseRevision, local.editId, local.priorEdit),
    );
    if (typeof result.conflict !== 'boolean') throw new Error('Invalid Dreame default robot result');
    value = shared(result.row);
    processed = { editId: local.editId, conflict: result.conflict };
  }
  const next = { format: 1, scope, value, processed };
  if (!isDeepStrictEqual(previous, next)) await write(file, next);
}
