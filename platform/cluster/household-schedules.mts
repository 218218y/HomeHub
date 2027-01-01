import { join } from 'node:path';
import { promises as fs } from 'node:fs';
import { optional, write } from '../paths.mts';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, previousReceipts, replicaScope, sendEdits } from './settings-replica.mts';

type Adapter = 'climate' | 'lighting';
/** What may become of a schedule that a computer was permitted to carry out. */
export const dispatchOutcomes: readonly string[] = [
  'unknown',
  'verified',
  'rejected',
  'unreachable',
  'unsupported',
  'superseded',
];
type Api = Pick<
  ControlPlane,
  | 'origin'
  | 'home'
  | 'householdSchedules'
  | 'changeHouseholdSchedule'
  | 'claimHouseholdSchedule'
  | 'finishHouseholdSchedule'
>;

export async function syncHouseholdSchedules(directory: string, adapter: Adapter, api: Api, rank = 0) {
  const scope = replicaScope(api);
  const file = join(directory, 'household-schedules-cloud.json');
  const snapshot = jsonObject(await api.householdSchedules(adapter));
  if (!isRevision(snapshot.revision)) throw new Error('Invalid household schedule revision');
  const previous = jsonObject(await optional(file, {}));
  const edits = Object.entries(jsonObject(await optional(join(directory, 'household-schedules-edits.json'), {})))
    .slice(0, 512)
    .map(([id, edit]) => [id, jsonObject(edit)] as const)
    .filter(([, edit]) => edit.editScope === scope);
  if (edits.some(([id]) => !isUuid(id))) throw new Error('Invalid household schedule edit');
  const { processed, complete, sent } = await sendEdits(
    {
      name: 'household schedule',
      // The cloud checks a schedule, and its rows are read again below with their next occurrences.
      value: input => input,
      row: input => input,
      change: (...change) => api.changeHouseholdSchedule(adapter, ...change),
    },
    edits,
    { items: {}, receipts: previousReceipts(previous, scope), accepts: () => true },
  );
  const view = sent ? jsonObject(await api.householdSchedules(adapter)) : snapshot;
  if (!isRevision(view.revision)) throw new Error('Invalid household schedule revision');
  const items = jsonObject(view.items);
  if (
    Object.keys(items).length > 512 ||
    Object.entries(items).some(([id, value]) => !isUuid(id) || !isRevision(jsonObject(value).revision))
  ) {
    throw new Error('Invalid household schedule projection');
  }
  await write(file, { scope, revision: view.revision, items, processed, rank, readAt: Date.now() });
  return complete;
}

// The app owns request identity and the monotonic dispatch budget. A consumed
// claim is never replayed even if the file reply or the computer is lost.
export async function householdScheduleRequests(directory: string, adapter: Adapter, api: Api) {
  const folder = join(directory, 'household-schedule-requests');
  const scope = replicaScope(api);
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
      if (typeof request.outcome === 'string' && dispatchOutcomes.includes(request.outcome)) {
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
      !isRevision(request.revision) ||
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
