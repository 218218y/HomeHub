import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, replicaScope, sendEdits, type Edit } from './settings-replica.mts';

// The home's default Dreame robot, shared by its computers. The engine writes
// default-device.json, this computer's latest choice, and never the projection.
// This writes default-device-cloud.json, the home's choice as the cluster holds
// it and whether the cluster has processed the local choice. The engine shows a
// local choice until then. Neither file selects a robot or sends it anything.
type Api = Pick<ControlPlane, 'origin' | 'home' | 'dreameDefaultDevice' | 'changeDreameDefaultDevice'>;
type Shared = { device: string | null; revision: number };
// One home has one default, so its only row and edit use a fixed key.
const key = 'home';

const robot = (value: unknown): value is string | null => value === null || isUuid(value);

function shared(value: unknown): Shared {
  const { device, revision } = jsonObject(value);
  if (!robot(device) || !isRevision(revision, 1)) throw new Error('Invalid Dreame default robot');
  return { device, revision };
}

/** The engine ignores a choice it cannot read, so it is not published either. */
async function localChoice(directory: string): Promise<Edit | null> {
  try {
    const { device, editId, editScope, baseRevision, priorEdit } = jsonObject(
      await optional(join(directory, 'default-device.json'), null),
    );
    const readable =
      robot(device) &&
      isUuid(editId) &&
      (editScope === null || typeof editScope === 'string') &&
      isRevision(baseRevision) &&
      (priorEdit === null || isUuid(priorEdit));
    return readable ? { value: device, editId, editScope, baseRevision, priorEdit } : null;
  } catch {
    return null;
  }
}

/** The projection is rewritten when it cannot be read. */
async function readProjection(file: string) {
  try {
    return jsonObject(await optional(file, {}));
  } catch {
    return {};
  }
}

export async function syncDreameDefaultDevice(directory: string, api: Api) {
  const file = join(directory, 'default-device-cloud.json');
  const scope = replicaScope(api);
  const previous = await readProjection(file);
  const row = await api.dreameDefaultDevice();
  const items: Record<string, Shared> = row === null ? {} : { [key]: shared(row) };
  const edit = await localChoice(directory);
  const { processed, complete } = await sendEdits(
    {
      name: 'Dreame default robot',
      value: input => input as string | null,
      row: shared,
      change: (_key, device, ...change) => api.changeDreameDefaultDevice(device, ...change),
    },
    edit ? [[key, edit]] : [],
    {
      items,
      receipts: { [key]: previous.scope === scope ? previous.processed : null },
      accepts: editScope => editScope === null || editScope === scope,
    },
  );
  const next = { format: 1, scope, value: items[key] ?? null, processed: processed[key] ?? null };
  if (!isDeepStrictEqual(previous, next)) await write(file, next);
  return complete;
}
