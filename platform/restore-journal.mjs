import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { optional, safeId, stateDir, write } from './paths.mjs';
import { endTransaction, save, state, validateState } from './state.mjs';

const journal = join(stateDir, 'system-restore.json');
export const finishRestore = () => fs.rm(journal, { force: true });

export async function beginRestore(entries) {
  if (await optional(journal, null)) throw new Error('An interrupted restore needs recovery.');
  await write(journal, { format: 1, entries });
}

export async function recoverRestore(components, beforeSwitch, afterSwitch) {
  const record = await optional(journal, null);
  if (record === null) return [];
  if (record.format !== 1 || !Array.isArray(record.entries) || !record.entries.length ||
      new Set(record.entries.map(entry => entry?.id)).size !== record.entries.length ||
      record.entries.some(entry => !components.includes(entry?.id) || !safeId(entry.candidate?.buildId) ||
        !safeId(entry.candidate?.generation) || !validateState(entry.before))) throw new Error('Invalid interrupted restore journal.');

  const switched = [];
  for (const { id, candidate, before } of record.entries) {
    const current = await state(id);
    if (current?.active?.generation === candidate.generation && current.active.buildId === candidate.buildId) {
      switched.push({ id, before });
    } else if ((current?.active?.generation ?? null) !== (before?.active?.generation ?? null) ||
      (current?.active?.buildId ?? null) !== (before?.active?.buildId ?? null)) throw new Error('Restore state changed unexpectedly.');
  }
  for (const { id } of switched) await beforeSwitch?.(id);
  for (const { id, before } of switched) {
    if (before) await save(id, before);
    else await fs.rm(join(stateDir, id + '.json'), { force: true });
  }
  for (const { id } of record.entries) await endTransaction(id);
  await finishRestore();
  for (const { id, before } of switched) await afterSwitch?.(id, before);
  return record.entries.map(entry => entry.id);
}
