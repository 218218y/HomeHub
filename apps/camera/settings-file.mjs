import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';

export async function readSettings(file) {
  const text = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('Invalid settings object');
  return value;
}

export async function writeSettings(file, value) {
  const directory = new URL('.', file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = new URL('.' + randomUUID() + '.tmp', directory);
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
}

export function serialSettings() {
  let pending = Promise.resolve();
  return action => {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  };
}
