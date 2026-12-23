import { join } from 'node:path';
import { promises as fs } from 'node:fs';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

type Adapter = 'climate' | 'lighting';
type Api = Pick<
  ControlPlane,
  | 'origin'
  | 'home'
  | 'householdSchedules'
  | 'changeHouseholdSchedule'
  | 'claimHouseholdSchedule'
  | 'finishHouseholdSchedule'
>;
const revision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export async function syncHouseholdSchedules(directory: string, adapter: Adapter, api: Api) {
  const scope = JSON.stringify([api.origin, api.home]);
  const file = join(directory, 'household-schedules-cloud.json');
  const snapshot = jsonObject(await api.householdSchedules(adapter));
  if (!revision(snapshot.revision)) throw new Error('Invalid household schedule revision');
  const old = jsonObject(await optional(file, {}));
  const acknowledged = old.scope === scope ? jsonObject(old.processed) : {};
  const processed: Record<string, unknown> = {};
  const edits = Object.entries(jsonObject(await optional(join(directory, 'household-schedules-edits.json'), {})));
  let changed = false;
  let writes = 0;
  let complete = true;
  for (const [id, raw] of edits.slice(0, 512)) {
    const edit = jsonObject(raw);
    if (edit.editScope !== scope) continue;
    if (
      !isUuid(id) ||
      !isUuid(edit.editId) ||
      !revision(edit.baseRevision) ||
      (edit.priorEdit !== null && !isUuid(edit.priorEdit))
    ) {
      throw new Error('Invalid household schedule edit');
    }
    const previous = jsonObject(acknowledged[id] ?? {});
    if (previous.editId === edit.editId && typeof previous.conflict === 'boolean') {
      processed[id] = previous;
      continue;
    }
    if (writes >= 8) {
      complete = false;
      continue;
    }
    writes++;
    const result = jsonObject(
      await api.changeHouseholdSchedule(adapter, id, edit.value, edit.baseRevision, edit.editId, edit.priorEdit),
    );
    if (typeof result.conflict !== 'boolean') throw new Error('Invalid household schedule result');
    processed[id] = { editId: edit.editId, conflict: result.conflict };
    changed = true;
  }
  const view = changed ? jsonObject(await api.householdSchedules(adapter)) : snapshot;
  if (!revision(view.revision)) throw new Error('Invalid household schedule revision');
  const items = jsonObject(view.items);
  if (
    Object.keys(items).length > 512 ||
    Object.entries(items).some(([id, value]) => !isUuid(id) || !revision(jsonObject(value).revision))
  ) {
    throw new Error('Invalid household schedule projection');
  }
  await write(file, { scope, revision: view.revision, items, processed, readAt: Date.now() });
  return complete;
}

// The app owns request identity and the monotonic dispatch budget. A consumed
// claim is never replayed even if the file reply or the computer is lost.
export async function householdScheduleRequests(directory: string, adapter: Adapter, api: Api) {
  const folder = join(directory, 'household-schedule-requests');
  const scope = JSON.stringify([api.origin, api.home]);
  const files = await fs.readdir(folder).catch(() => []);
  for (const name of files.slice(0, 128)) {
    const match = /^([a-f0-9-]{36})\.(request|finish|reply)\.json$/.exec(name);
    if (!match || !isUuid(match[1])) continue;
    const path = join(folder, name);
    if (match[2] === 'reply') {
      const stat = await fs.stat(path).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 30000) await fs.rm(path, { force: true });
      continue;
    }
    const body = await optional(path, null);
    if (body === null) continue;
    const request = jsonObject(body);
    if (match[2] === 'finish') {
      if (typeof request.outcome === 'string' && ['unknown', 'verified', 'rejected'].includes(request.outcome)) {
        await api.finishHouseholdSchedule(match[1], request.outcome);
      }
      await fs.rm(path, { force: true });
      continue;
    }
    const reply = join(folder, match[1] + '.reply.json');
    if ((await optional(reply, null)) !== null) continue;
    if (
      request.scope !== scope ||
      typeof request.expires !== 'number' ||
      request.expires * 1000 <= Date.now() ||
      request.expires * 1000 > Date.now() + 10000 ||
      !revision(request.revision) ||
      typeof request.device !== 'string' ||
      typeof request.stamp !== 'number' ||
      !Number.isFinite(request.stamp)
    ) {
      await fs.rm(path, { force: true });
      continue;
    }
    const result = await api.claimHouseholdSchedule(
      adapter,
      request.device,
      request.revision,
      request.stamp,
      request.action,
    );
    await write(reply, result === null ? {} : jsonObject(result));
  }
}
