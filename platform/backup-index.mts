import { stateId } from './component-state.mts';
import { storageParts, uniqueStorageName } from './storage-paths.mts';

// Format 1 (HOMEHUB\x01) limits; keep the wire format and existing ceilings.
export const archiveLimit = 8 * 1024 ** 3;
export const indexLimit = 4 * 1024 ** 2;
export const recordLimit = 24000;
export type BackupIndexEntry = { name: string; kind: 'directory' } | { name: string; kind: 'file'; bytes: number };
export type BackupIndex = { id: string; entries: BackupIndexEntry[] };

export function backupParts(name: unknown): string[] {
  if (typeof name !== 'string' || name.length > 512) throw new Error('Invalid backup path');
  try {
    return storageParts(name);
  } catch {
    throw new Error('Invalid backup path');
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate before extraction, using the exact spelling of every parent. */
export function validateBackupIndex(index: unknown): BackupIndex {
  if (!object(index) || !stateId(index.id) || !Array.isArray(index.entries) || index.entries.length > recordLimit) {
    throw new Error('Invalid backup index');
  }
  const names = new Map<string, BackupIndexEntry['kind']>();
  const aliases = new Set<string>();
  const entries: BackupIndexEntry[] = [];
  let total = 0;
  const input: unknown[] = index.entries;
  for (const raw of input) {
    if (!object(raw) || typeof raw.name !== 'string') throw new Error('Invalid backup path');
    const name = raw.name;
    const parts = backupParts(name);
    const parent = parts.slice(0, -1).join('/');
    uniqueStorageName(aliases, name);
    if ((parent && names.get(parent) !== 'directory') || (raw.kind !== 'file' && raw.kind !== 'directory')) {
      throw new Error('Conflicting backup paths');
    }
    names.set(name, raw.kind);
    if (raw.kind === 'directory') entries.push({ name, kind: 'directory' });
    else {
      const bytes = raw.bytes;
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || (total += bytes) > archiveLimit) {
        throw new Error('Invalid backup size');
      }
      entries.push({ name, kind: 'file', bytes });
    }
  }
  if (names.get('backup.json') !== 'file') throw new Error('Backup manifest is missing');
  return { id: index.id, entries };
}
