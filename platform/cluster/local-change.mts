import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { optional, write } from '../paths.mts';
import { jsonObject } from './control-plane.mts';

// A cheap, network-free answer to "did this computer change the files a replica pushes?".
// Files contribute their modification time and size; a folder contributes its entries, so a
// request or edit that appears, changes or disappears changes the fingerprint.
export async function localFingerprint(directory: string, names: readonly string[]) {
  const parts: string[] = [];
  for (const name of names) {
    const stat = await fs.stat(join(directory, name)).catch(() => null);
    if (!stat) {
      parts.push(`${name}:-`);
      continue;
    }
    if (!stat.isDirectory()) {
      parts.push(`${name}:${stat.mtimeMs}:${stat.size}`);
      continue;
    }
    const entries = (await fs.readdir(join(directory, name)).catch(() => [] as string[])).sort().slice(0, 256);
    for (const entry of entries) {
      const inner = await fs.stat(join(directory, name, entry)).catch(() => null);
      parts.push(`${name}/${entry}:${inner ? `${inner.mtimeMs}:${inner.size}` : '-'}`);
    }
    parts.push(`${name}/:${entries.length}`);
  }
  return parts.join('|');
}

// The applications accept a cloud copy only while its readAt is recent (15-20 seconds). readAt means
// "known to be the cloud's current state at", so while the heads prove that nothing moved, the stamp
// is renewed here without a request. The caller must hold the component and must already have the
// proof; without it the stamp ages and the applications stop trusting the copy, as they should.
export const confirmEvery = 5_000;
export async function confirmProjection(file: string, scope: string, rank = 0, now = Date.now()) {
  const saved = await optional(file, undefined);
  if (saved === undefined) return false;
  const projection = jsonObject(saved);
  if (projection.scope !== scope || typeof projection.readAt !== 'number') return false;
  await write(file, { ...projection, rank, readAt: now });
  return true;
}
