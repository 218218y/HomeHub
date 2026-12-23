// @ts-check
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { optional, safeId } from './paths.mjs';
import { verify } from './integrity.mjs';
import { isBackupManifest } from './backup-contract.mts';

/** @param {unknown} value */
export function backupPolicy(value) {
  if (value === null) return null;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(key => !['enabled', 'intervalHours', 'keep', 'minimumFreeMiB'].includes(key)) ||
    !('enabled' in value) ||
    typeof value.enabled !== 'boolean'
  )
    throw new Error('Invalid automatic backup policy');
  if (!value.enabled) return null;
  const { intervalHours, keep, minimumFreeMiB } = /** @type {Record<string, unknown>} */ (value);
  if (
    typeof intervalHours !== 'number' ||
    !Number.isInteger(intervalHours) ||
    intervalHours < 1 ||
    intervalHours > 720 ||
    typeof keep !== 'number' ||
    !Number.isInteger(keep) ||
    keep < 2 ||
    keep > 30 ||
    typeof minimumFreeMiB !== 'number' ||
    !Number.isInteger(minimumFreeMiB) ||
    minimumFreeMiB < 128 ||
    minimumFreeMiB > 102400
  ) {
    throw new Error('Invalid automatic backup interval, retention or free space');
  }
  return { intervalHours, keep, minimumFreeMiB };
}

/** @param {string} root */
export async function automaticBackups(root) {
  const directories = await fs.readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  /** @type {{ id: string, date: number }[]} */
  const records = [];
  for (const directory of directories.filter(entry => entry.isDirectory() && safeId(entry.name))) {
    const manifest = await optional(join(root, directory.name, 'backup.json'), null).catch(() => null);
    if (isBackupManifest(manifest, directory.name) && manifest.format === 1 && manifest.automatic === true) {
      records.push({ id: manifest.id, date: Date.parse(manifest.createdAt) });
    }
  }
  return records.sort((left, right) => right.date - left.date || left.id.localeCompare(right.id));
}

/** @param {string} path */
export async function freeMiB(path) {
  const stats = await fs.statfs(path, { bigint: true });
  return Number((stats.bavail * stats.bsize) / (1024n * 1024n));
}

/** @param {string} root @param {number} keep @param {(id: string) => boolean} inUse */
export async function pruneAutomatic(root, keep, inUse) {
  const records = await automaticBackups(root);
  /** @type {string[]} */
  const removed = [];
  if (records.length <= keep) return removed;
  const base = await fs.realpath(root);
  let retained = 0;
  // Invalid recent manifests must not consume the recovery-point quota.
  // Never delete corrupt or pinned copies; retain at least keep verified copies.
  for (const { id } of records) {
    const target = join(root, id);
    if (!(await fs.lstat(target)).isDirectory() || dirname(await fs.realpath(target)) !== base) continue;
    const verified = await verify(
      target,
      'backup.json',
      manifest => isBackupManifest(manifest, id) && manifest.format === 1 && manifest.automatic === true,
    ).catch(() => null);
    if (!verified) continue;
    if (retained < keep) {
      retained++;
      continue;
    }
    if (inUse(id)) continue;
    await fs.rm(target, { recursive: true });
    removed.push(id);
  }
  return removed;
}
