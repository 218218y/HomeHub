import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { safeId } from './paths.mjs';
import { sha256, verify } from './integrity.mjs';

export function backupManifest(directory, id) {
  return verify(directory, 'backup.json', record => record.id === id &&
    [1, 2].includes(record.format) && Array.isArray(record.apps) && record.apps.length > 0);
}

function within(path, parent) {
  const tail = relative(parent, path);
  return !tail || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep));
}

export async function exportBackup(sourceRoot, id, directory, protectedPaths) {
  if (!safeId(id) || typeof directory !== 'string' || !isAbsolute(directory) ||
      (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\[^?.\\/][^\\/]*[\\/][^\\/]+)/i.test(directory))) {
    throw new Error('Use backup-export ID with an existing absolute destination directory');
  }
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid backup destination directory');
  const root = await fs.realpath(directory);
  for (const folder of protectedPaths) {
    const protectedRoot = await fs.realpath(folder);
    if (within(root, protectedRoot) || within(protectedRoot, root)) throw new Error('Use a separate backup directory');
  }
  const source = join(sourceRoot, id);
  const record = await backupManifest(source, id);
  const hash = await sha256(join(source, 'backup.json'));
  const target = join(root, id);
  const existing = await fs.lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing) {
    await backupManifest(target, id);
    if (await sha256(join(target, 'backup.json')) !== hash) throw new Error('A different backup already uses that ID');
    return { id, portable: record.format === 2, verified: true, unchanged: true };
  }
  const stage = await fs.mkdtemp(join(root, '.homehub-export-'));
  try {
    const copy = join(stage, id);
    await fs.cp(source, copy, { recursive: true, errorOnExist: true, force: false });
    await backupManifest(copy, id);
    if (await sha256(join(copy, 'backup.json')) !== hash) throw new Error('Backup changed while exporting');
    await fs.rename(copy, target);
    return { id, portable: record.format === 2, verified: true };
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}
