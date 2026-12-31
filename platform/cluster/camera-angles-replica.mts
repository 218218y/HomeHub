import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, previousReceipts, replicaScope, sendEdits } from './settings-replica.mts';

type Api = Pick<ControlPlane, 'origin' | 'home' | 'cameraAngles' | 'changeCameraAngles'>;
const cameraId = /^(device-)?[0-9a-f]{24}$/;
const angleId = /^[0-9a-f]{24}$/;
const isPart = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

/** The saved angles of one camera. */
function angles(input: unknown) {
  if (!Array.isArray(input) || input.length > 64) throw new Error('Invalid camera angles');
  return input.map(item => {
    const { id, name, angle, elevation } = jsonObject(item);
    if (typeof id !== 'string' || !angleId.test(id) || typeof name !== 'string' || !name)
      throw new Error('Invalid camera angle');
    if (!isPart(angle) || !isPart(elevation)) throw new Error('Invalid camera angle direction');
    return { id, name, angle, elevation };
  });
}

function row(input: unknown) {
  const value = jsonObject(input);
  if (!isRevision(value.revision, 1)) throw new Error('Invalid camera angles revision');
  return { angles: angles(value.angles), revision: value.revision };
}

export async function syncCameraAngles(directory: string, api: Api) {
  const file = join(directory, 'camera-angles-cloud.json');
  const scope = replicaScope(api);
  const previous = jsonObject(await optional(file, {}));
  const rows = Object.entries(jsonObject(await api.cameraAngles()));
  const local = Object.entries(jsonObject(await optional(join(directory, 'camera-angles.json'), {})));
  if (rows.length > 64 || [...rows, ...local].some(([id]) => !cameraId.test(id)))
    throw new Error('Invalid camera angle rows');
  const items = Object.fromEntries(rows.map(([id, input]) => [id, row(input)]));
  const { processed, complete } = await sendEdits(
    { name: 'camera angles', value: angles, row, change: (...change) => api.changeCameraAngles(...change) },
    local.map(([id, input]) => {
      const { angles: value, ...edit } = jsonObject(input);
      return [id, { ...edit, value }];
    }),
    {
      items,
      receipts: previousReceipts(previous, scope),
      accepts: editScope => editScope === null || editScope === scope,
    },
  );
  const next = { format: 1, scope, items, processed };
  if (!isDeepStrictEqual(previous, next)) await write(file, next);
  return complete;
}
