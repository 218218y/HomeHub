import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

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

function revision(input: unknown, min: number): input is number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= min && input <= 0x7fffffff;
}

function row(input: unknown) {
  const entry = jsonObject(input);
  if (!revision(entry.revision, 1)) throw new Error('Invalid Dreame cleaning default revision');
  return { revision: entry.revision, value: defaults(entry.value) };
}

export async function syncDreameCleaningDefaults(directory: string, api: Api) {
  const file = join(directory, 'cleaning-defaults-cloud.json');
  const scope = JSON.stringify([api.origin, api.home]);
  const old = jsonObject(await optional(file, {}));
  const acknowledged = old.scope === scope ? jsonObject(old.processed) : {};
  const entries = Object.entries(jsonObject(await api.dreameCleaningDefaults()));
  if (entries.length > 32) throw new Error('Too many Dreame cleaning defaults');
  const items: Record<string, ReturnType<typeof row>> = {};
  for (const [id, data] of entries) {
    if (!isUuid(id)) throw new Error('Invalid Dreame robot ID');
    items[id] = row(data);
  }
  const processed: Record<string, { editId: string; conflict: boolean }> = {};
  const edits = Object.entries(jsonObject(await optional(join(directory, 'cleaning-defaults.json'), {})));
  if (edits.length > 32) throw new Error('Too many Dreame cleaning default edits');
  for (const [id, data] of edits) {
    const edit = jsonObject(data);
    if (
      !isUuid(id) ||
      !isUuid(edit.editId) ||
      !revision(edit.baseRevision, 0) ||
      (edit.priorEdit !== null && !isUuid(edit.priorEdit))
    )
      throw new Error('Invalid Dreame cleaning default edit');
    if (edit.editScope !== null && edit.editScope !== scope) continue;
    const previous = jsonObject(acknowledged[id] ?? {});
    if (previous.editId === edit.editId && typeof previous.conflict === 'boolean') {
      processed[id] = { editId: edit.editId, conflict: previous.conflict };
      continue;
    }
    const outcome = jsonObject(
      await api.changeDreameCleaningDefaults(id, defaults(edit.value), edit.baseRevision, edit.editId, edit.priorEdit),
    );
    if (typeof outcome.conflict !== 'boolean') throw new Error('Invalid Dreame cleaning default result');
    if (outcome.row !== null) items[id] = row(outcome.row);
    processed[id] = { editId: edit.editId, conflict: outcome.conflict };
  }
  const next = { scope, items, processed };
  if (!isDeepStrictEqual(old, next)) await write(file, next);
}
