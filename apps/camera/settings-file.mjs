import { mkdir, readFile } from 'node:fs/promises';
import { writeAtomicJson } from './atomic-json.mjs';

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
