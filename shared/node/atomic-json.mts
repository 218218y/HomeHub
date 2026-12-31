import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export async function retryFileAccess<T>(operation: () => Promise<T>): Promise<T> {
  // Windows scanners and readers can briefly hold files open.
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (attempt >= 4 || typeof code !== 'string' || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

export const writeAtomicJson = (location: string | URL, value: unknown, space?: number, newline: string = '') =>
  writeAtomicFile(location, JSON.stringify(value, null, space) + newline);

export async function writeAtomicFile(location: string | URL, content: string | Uint8Array) {
  const path = location instanceof URL ? fileURLToPath(location) : location;
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await retryFileAccess(() => fs.rename(temporary, path));
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}
