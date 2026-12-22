import { promises as fs } from 'node:fs';
import { join } from 'node:path';

// A cheap, network-free answer to "did this computer change the files a replica pushes?".
// Files contribute their modification time and size; a folder contributes its entries, so a
// request or edit that appears, changes or disappears changes the fingerprint.
export async function localFingerprint(directory: string, names: readonly string[]) {
  const parts: string[] = [];
  for (const name of names) {
    const stat = await fs.stat(join(directory, name)).catch(() => null);
    if (!stat) { parts.push(`${name}:-`); continue; }
    if (!stat.isDirectory()) { parts.push(`${name}:${stat.mtimeMs}:${stat.size}`); continue; }
    const entries = (await fs.readdir(join(directory, name)).catch(() => [] as string[])).sort().slice(0, 256);
    for (const entry of entries) {
      const inner = await fs.stat(join(directory, name, entry)).catch(() => null);
      parts.push(`${name}/${entry}:${inner ? `${inner.mtimeMs}:${inner.size}` : '-'}`);
    }
    parts.push(`${name}/:${entries.length}`);
  }
  return parts.join('|');
}
