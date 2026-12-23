import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

type Api = Pick<ControlPlane, 'origin' | 'home' | 'cameraPresentation' | 'changeCameraPresentation'>;
type Row = { alias: string; room: string; revision: number };
type Processed = Record<string, { editId: string; conflict: boolean }>;
const cameraId = /^(device-)?[0-9a-f]{24}$/;
const label = (value: unknown): value is string =>
  typeof value === 'string' && [...value].length <= 80 && !/[\u0000-\u001f\u007f]/u.test(value);

function cloudRow(value: unknown): Row {
  const { alias, room, revision } = jsonObject(value);
  if (
    !label(alias) ||
    !label(room) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new Error('Invalid camera presentation snapshot');
  }
  return { alias, room, revision };
}

export async function syncCameraPresentation(directory: string, api: Api) {
  const file = join(directory, 'camera-presentation-cloud.json');
  const scope = JSON.stringify([api.origin, api.home]);
  const previous = jsonObject(await optional(file, {}));
  const processed: Processed = {};
  const acknowledged = previous.scope === scope ? jsonObject(previous.processed) : {};
  const items: Record<string, Row> = {};
  const snapshot = Object.entries(jsonObject(await api.cameraPresentation()));
  if (snapshot.length > 512) throw new Error('Invalid camera presentation snapshot');
  for (const [id, row] of snapshot) {
    if (!cameraId.test(id)) throw new Error('Invalid camera presentation key');
    items[id] = cloudRow(row);
  }

  const local = jsonObject(await optional(join(directory, 'camera-presentation.json'), {}));
  const deadline = performance.now() + 8000;
  let writes = 0;
  let complete = true;
  for (const [id, value] of Object.entries(local)) {
    if (!cameraId.test(id) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const { alias, room, editId, baseRevision, priorEdit, editScope } = jsonObject(value);
    if (!label(alias) || !label(room)) continue;
    if (!isUuid(editId)) {
      // Import an existing local label only when this camera has no shared record.
      if (items[id] || (!alias && !room)) continue;
    } else {
      const receipt = acknowledged[id] as Processed[string] | undefined;
      if (receipt?.editId === editId) {
        processed[id] = receipt;
        continue;
      }
      if (editScope !== null && editScope !== scope) continue;
    }
    if (writes >= 8 || performance.now() >= deadline) {
      complete = false;
      continue;
    }
    writes++;
    const base =
      isUuid(editId) && typeof baseRevision === 'number' && Number.isSafeInteger(baseRevision) && baseRevision >= 0
        ? baseRevision
        : 0;
    const result = jsonObject(
      await api.changeCameraPresentation(
        id,
        { alias, room },
        base,
        isUuid(editId) ? editId : randomUUID(),
        isUuid(priorEdit) ? priorEdit : null,
      ),
    );
    if (typeof result.conflict !== 'boolean') throw new Error('Invalid camera presentation result');
    if (result.row !== null) items[id] = cloudRow(result.row);
    if (isUuid(editId)) processed[id] = { editId, conflict: result.conflict };
  }
  const next = { format: 1, scope, items, processed };
  if (!isDeepStrictEqual(previous, next)) await write(file, next);
  return complete;
}
