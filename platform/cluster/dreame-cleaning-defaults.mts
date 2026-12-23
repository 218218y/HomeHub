import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import { isRevision, previousReceipts, replicaScope, sendEdits } from './settings-replica.mts';

type Api = Pick<ControlPlane, 'home' | 'origin' | 'dreameCleaningDefaults' | 'changeDreameCleaningDefaults'>;

function defaults(input: unknown) {
  const { mode, passes, sweepPasses, mopPasses, separate } = jsonObject(input);
  if (
    (mode !== null && (typeof mode !== 'string' || !['sweep', 'mop', 'both', 'sweepThenMop'].includes(mode))) ||
    [passes, sweepPasses, mopPasses].some(value => value !== 1 && value !== 2 && value !== 3) ||
    typeof separate !== 'boolean'
  )
    throw new Error('Invalid Dreame cleaning defaults');
  return { mode, passes, sweepPasses, mopPasses, separate };
}

function row(input: unknown) {
  const entry = jsonObject(input);
  if (!isRevision(entry.revision, 1)) throw new Error('Invalid Dreame cleaning default revision');
  return { revision: entry.revision, value: defaults(entry.value) };
}

export async function syncDreameCleaningDefaults(directory: string, api: Api) {
  const file = join(directory, 'cleaning-defaults-cloud.json');
  const scope = replicaScope(api);
  const previous = jsonObject(await optional(file, {}));
  const entries = Object.entries(jsonObject(await api.dreameCleaningDefaults()));
  if (entries.length > 32) throw new Error('Too many Dreame cleaning defaults');
  const items: Record<string, ReturnType<typeof row>> = {};
  for (const [id, data] of entries) {
    if (!isUuid(id)) throw new Error('Invalid Dreame robot ID');
    items[id] = row(data);
  }
  const edits = Object.entries(jsonObject(await optional(join(directory, 'cleaning-defaults.json'), {})));
  if (edits.length > 32 || edits.some(([id]) => !isUuid(id))) throw new Error('Invalid Dreame cleaning default edits');
  const { processed, complete } = await sendEdits(
    {
      name: 'Dreame cleaning default',
      value: defaults,
      row,
      change: (...change) => api.changeDreameCleaningDefaults(...change),
    },
    edits.map(([id, edit]) => [id, jsonObject(edit)]),
    {
      items,
      receipts: previousReceipts(previous, scope),
      accepts: editScope => editScope === null || editScope === scope,
    },
  );
  const next = { scope, items, processed };
  if (!isDeepStrictEqual(previous, next)) await write(file, next);
  return complete;
}
