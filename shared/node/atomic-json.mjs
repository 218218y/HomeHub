import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export async function retryFileAccess(operation) {
  // Windows scanners and readers can briefly hold files open.
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

export async function writeAtomicJson(location, value, space, newline = '') {
  const path = location instanceof URL ? fileURLToPath(location) : location;
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(value, null, space) + newline); await file.sync(); }
    finally { await file.close(); }
    await retryFileAccess(() => fs.rename(temporary, path));
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}
