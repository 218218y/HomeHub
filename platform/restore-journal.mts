import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { read, stateDir, write } from './paths.mts';
import { endTransaction, save, state } from './state.mts';
import { isRecord } from './record.mts';
import { isComponentState, isVersionPointer, sameVersion } from './component-state.mts';

import type { ComponentId } from './runtime-contract.mts';
import type { ComponentState } from './component-state.mts';
import type { VersionPointer } from './component-state.mts';
type RestoreEntry = { id: ComponentId; candidate: VersionPointer; before: ComponentState | null; holdOriginal?: true };
type RestoreRecord =
  { format: 1; entries: RestoreEntry[] } | { format: 2; phase: 'applying' | 'committed'; entries: RestoreEntry[] };

const journal = join(stateDir, 'system-restore.json');
export const finishRestore = () => fs.rm(journal, { force: true });

export async function beginRestore(entries: RestoreEntry[]) {
  if (await journalExists()) throw new Error('An interrupted restore needs recovery.');
  await write(journal, { format: 2, phase: 'applying', entries });
}

export const commitRestore = (entries: RestoreEntry[]): Promise<void> =>
  write(journal, { format: 2, phase: 'committed', entries });

async function journalExists() {
  return fs.lstat(journal).then(
    stat => {
      if (!stat.isFile()) throw new Error('Invalid restore journal path.');
      return true;
    },
    error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

const isEntry = (value: unknown, components: readonly string[]): value is RestoreEntry =>
  isRecord(value) &&
  components.some(id => id === value.id) &&
  isVersionPointer(value.candidate) &&
  isComponentState(value.before) &&
  (value.holdOriginal === undefined || value.holdOriginal === true);

function isRestoreRecord(value: unknown, components: readonly string[]): value is RestoreRecord {
  if (!isRecord(value) || !Array.isArray(value.entries) || !value.entries.length) return false;
  if (value.format !== 1 && !(value.format === 2 && (value.phase === 'applying' || value.phase === 'committed')))
    return false;
  const { entries } = value;
  return (
    entries.every(entry => isEntry(entry, components)) &&
    new Set(entries.map(entry => entry.id)).size === entries.length
  );
}

export async function restoreRecord(components: readonly string[]): Promise<RestoreRecord | null> {
  if (!(await journalExists())) return null;
  const record = await read(journal);
  if (!isRestoreRecord(record, components)) throw new Error('Invalid interrupted restore journal.');
  return record;
}

export async function recoverRestore(record: RestoreRecord, stop: (id: ComponentId) => Promise<unknown>) {
  if (record.format === 2 && record.phase === 'committed') {
    for (const { id, candidate } of record.entries) {
      const current = await state(id);
      if (!sameVersion(current?.active, candidate)) {
        throw new Error('Committed restore pointer is inconsistent.');
      }
      await endTransaction(id);
    }
    try {
      await finishRestore();
    } catch {
      return 'cleanupPending';
    }
    return 'committed';
  }
  const changes: Pick<RestoreEntry, 'id' | 'before' | 'holdOriginal'>[] = [];
  for (const { id, candidate, before, holdOriginal } of record.entries) {
    const current = await state(id);
    if (sameVersion(current?.active, candidate)) {
      changes.push({ id, before, ...(holdOriginal && { holdOriginal }) });
    } else if (!sameVersion(current?.active, before?.active)) throw new Error('Restore state changed unexpectedly.');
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
