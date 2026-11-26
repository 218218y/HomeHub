import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

import { dataDirectory as directory } from './runtime-paths.mjs';
const file = new URL('camera-presentation.json', directory);
const text = value => typeof value === 'string' && value.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(value);
let writes = Promise.resolve();

export async function cameraPresentation() {
  try {
    const entries = JSON.parse(await readFile(file, 'utf8'));
    return new Map(Object.entries(entries).filter(([id, value]) =>
      /^(?:device-)?[0-9a-f]{24}$/.test(id) && text(value?.alias) && text(value?.room)));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
}

export async function presentationInput(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2048) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!text(value?.alias) || !text(value?.room) || Object.keys(value).length !== 2) return null;
    return { alias: value.alias.trim(), room: value.room.trim() };
  } catch {
    return null;
  }
}

export function saveCameraPresentation(id, value) {
  const operation = writes.then(async () => {
    const entries = await cameraPresentation();
    if (value.alias || value.room) entries.set(id, value);
    else entries.delete(id);
    await mkdir(directory, { recursive: true });
    const temporary = new URL('camera-presentation-' + randomUUID() + '.tmp', directory);
    try {
      await writeFile(temporary, JSON.stringify(Object.fromEntries(entries)), { flag: 'wx' });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  });
  writes = operation.catch(() => {});
  return operation;
}
