import { mkdir } from 'node:fs/promises';
import { writeAtomicJson } from './atomic-json.mjs';

export { readJsonRecord as readSettings } from './camera-persistence.mts';

export async function writeSettings(file, value) {
  const directory = new URL('.', file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeAtomicJson(file, value);
}

export function serialSettings() {
  let pending = Promise.resolve();
  return action => {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  };
}
