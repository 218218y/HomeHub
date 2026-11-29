import { constants, promises as fs } from 'node:fs';
import { join } from 'node:path';

const token = 'session.dpapi';
export const dreameRevocation = 'session.dpapi.revoked';

export function withoutDreameToken<T extends { persistent?: readonly string[] }>(layout: T): T {
  return layout.persistent ? { ...layout, persistent: layout.persistent.filter(name => name !== token) } : layout;
}

async function accountFile(directory: string, name: string) {
  const path = join(directory, name);
  const stat = await fs.lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && !stat.isFile()) throw new Error('Invalid Dreame account file');
  return stat ? path : null;
}

export async function restoreWithoutDreameAccount(target: string): Promise<void> {
  // A historical backup must never grant account access, including on the original computer.
  await fs.writeFile(join(target, dreameRevocation), '', { flag: 'ax' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function keepActiveDreameAccount(target: string, active: string): Promise<void> {
  // Called with the engine stopped and the candidate still unpublished.
  const marker = await accountFile(active, dreameRevocation);
  const credential = marker ? null : await accountFile(active, token);
  await fs.rm(join(target, dreameRevocation), { force: true });
  if (marker) await fs.copyFile(marker, join(target, dreameRevocation), constants.COPYFILE_EXCL);
  if (credential) await fs.copyFile(credential, join(target, token), constants.COPYFILE_EXCL);
}
