import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { read, safeId, stateDir, write } from './paths.mjs';
import { endTransaction, save, state, validateState } from './state.mjs';

const journal = join(stateDir, 'system-restore.json');
export const finishRestore = () => fs.rm(journal, { force: true });

export async function beginRestore(entries) {
  if (await journalExists()) throw new Error('An interrupted restore needs recovery.');
  await write(journal, { format: 2, phase: 'applying', entries });
}

export const commitRestore = entries => write(journal, { format: 2, phase: 'committed', entries });

async function journalExists() {
  return fs.lstat(journal).then(stat => {
    if (!stat.isFile()) throw new Error('Invalid restore journal path.');
    return true;
  }, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

export async function restoreRecord(components) {
  if (!await journalExists()) return null;
  const record = await read(journal);
  if (!(record?.format === 1 || (record?.format === 2 && ['applying', 'committed'].includes(record.phase))) ||
      !Array.isArray(record.entries) || !record.entries.length ||
      new Set(record.entries.map(entry => entry?.id)).size !== record.entries.length ||
      record.entries.some(entry => !components.includes(entry?.id) || !safeId(entry.candidate?.buildId) ||
        !safeId(entry.candidate?.generation) || !validateState(entry.before) ||
        (entry.holdOriginal !== undefined && entry.holdOriginal !== true))) throw new Error('Invalid interrupted restore journal.');
  return record;
}

export async function recoverRestore(record, stop) {
  if (record.format === 2 && record.phase === 'committed') {
    for (const { id, candidate } of record.entries) {
      const current = await state(id);
      if (current?.active.buildId !== candidate.buildId || current.active.generation !== candidate.generation) {
        throw new Error('Committed restore pointer is inconsistent.');
      }
      await endTransaction(id);
    }
    try { await finishRestore(); }
    catch { return 'cleanupPending'; }
    return 'committed';
  }
  const changes = [];
  for (const { id, candidate, before, holdOriginal } of record.entries) {
    const current = await state(id);
    if (current?.active?.generation === candidate.generation && current.active.buildId === candidate.buildId) {
      changes.push({ id, before, holdOriginal });
    } else if ((current?.active?.generation ?? null) !== (before?.active?.generation ?? null) ||
      (current?.active?.buildId ?? null) !== (before?.active?.buildId ?? null)) throw new Error('Restore state changed unexpectedly.');
    else if (holdOriginal && current?.desired === 'running') changes.push({ id, before, holdOriginal });
  }
  // A failed state write leaves the journal intact. The next attempt accepts
  // both original and candidate states and finishes the remaining writes.
  for (const { id } of record.entries) await stop(id);
  for (const { id, before, holdOriginal } of changes) {
    if (before) await save(id, holdOriginal ? { ...before, desired: 'stopped' } : before);
    else await fs.rm(join(stateDir, id + '.json'), { force: true });
  }
  for (const { id } of record.entries) await endTransaction(id);
  await finishRestore();
}
