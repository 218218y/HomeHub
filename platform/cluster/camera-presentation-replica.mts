import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import {
  isRevision,
  previousReceipts,
  replicaScope,
  sendEdits,
  type Edit,
  type InitialValue,
} from './settings-replica.mts';

type Api = Pick<ControlPlane, 'origin' | 'home' | 'cameraPresentation' | 'changeCameraPresentation'>;
type Labels = { alias: string; room: string };
type Row = Labels & { revision: number };
const cameraId = /^(device-)?[0-9a-f]{24}$/;
const label = (value: unknown): value is string =>
  typeof value === 'string' && [...value].length <= 80 && !/[\u0000-\u001f\u007f]/u.test(value);

function cloudRow(value: unknown): Row {
  const { alias, room, revision } = jsonObject(value);
  if (!label(alias) || !label(room) || !isRevision(revision, 1)) {
    throw new Error('Invalid camera presentation snapshot');
  }
  return { alias, room, revision };
}

export async function syncCameraPresentation(directory: string, api: Api) {
  const file = join(directory, 'camera-presentation-cloud.json');
  const scope = replicaScope(api);
  const previous = jsonObject(await optional(file, {}));
  const items: Record<string, Row> = {};
  const snapshot = Object.entries(jsonObject(await api.cameraPresentation()));
  if (snapshot.length > 512) throw new Error('Invalid camera presentation snapshot');
  for (const [id, row] of snapshot) {
    if (!cameraId.test(id)) throw new Error('Invalid camera presentation key');
    items[id] = cloudRow(row);
  }

  const local = jsonObject(await optional(join(directory, 'camera-presentation.json'), {}));
  const edits: [string, Edit | InitialValue][] = [];
  for (const [id, input] of Object.entries(local)) {
    // The camera application ignores a label it cannot read, so it is not published either.
    if (!cameraId.test(id) || !input || typeof input !== 'object' || Array.isArray(input)) continue;
    const { alias, room, editId, baseRevision, priorEdit, editScope } = jsonObject(input);
    if (!label(alias) || !label(room)) continue;
    const value: Labels = { alias, room };
    if (isUuid(editId)) {
      edits.push([
        id,
        {
          value,
          editId,
          editScope,
          baseRevision: isRevision(baseRevision) ? baseRevision : 0,
          priorEdit: isUuid(priorEdit) ? priorEdit : null,
        },
      ]);
    } else if (alias || room) edits.push([id, { value, initial: true }]);
  }
  const { processed, complete } = await sendEdits(
    {
      name: 'camera presentation',
      value: input => input as Labels,
      row: cloudRow,
      change: (...change) => api.changeCameraPresentation(...change),
    },
    edits,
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
