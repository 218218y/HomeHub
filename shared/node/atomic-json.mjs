// @ts-check
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
export async function retryFileAccess(operation) {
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

/**
 * @param {string | URL} location
 * @param {unknown} value
 * @param {number} [space]
 * @param {string} [newline]
 */
export async function writeAtomicJson(location, value, space, newline = '') {
  const path = location instanceof URL ? fileURLToPath(location) : location;
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value, null, space) + newline);
      await file.sync();
    } finally {
      await file.close();
    }
    await retryFileAccess(() => fs.rename(temporary, path));
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}
