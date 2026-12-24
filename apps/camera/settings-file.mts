import { mkdir } from 'node:fs/promises';
import { writeAtomicJson } from './atomic-json.mts';

export { readJsonRecord as readSettings } from './camera-persistence.mts';

export async function writeSettings(file: URL, value: unknown) {
  const directory = new URL('.', file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeAtomicJson(file, value);
}

export function serialSettings() {
  let pending: Promise<unknown> = Promise.resolve();
  return <T,>(action: () => Promise<T> | T): Promise<T> => {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  };
}
