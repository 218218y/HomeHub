// @ts-check
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomicJson } from './atomic-json.mjs';
import { runtimeRegistry } from './runtime-contract.mts';
export { stateId as safeId } from './component-state.mts';

export const runtime = fileURLToPath(new URL('.', import.meta.url));
function localAppData() {
  const value = process.env.LOCALAPPDATA;
  if (!value) throw new Error('LOCALAPPDATA is not set');
  return value;
}
export const install = resolve(process.env.HOMEHUB_INSTALL || join(localAppData(), 'Programs', 'HomeHub'));
export const data = resolve(process.env.HOMEHUB_DATA || join(localAppData(), 'HomeHub'));
export const pipe =
  '\\\\.\\pipe\\HomeHub-' + createHash('sha256').update(install.toLowerCase()).digest('hex').slice(0, 32);
export const stateDir = join(data, 'state');
/** Parsed JSON from disk. Callers validate its shape. @type {(path: string) => Promise<any>} */
export const read = async path => JSON.parse((await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
/** @param {string} path @param {unknown} fallback @returns {Promise<any>} */
export async function optional(path, fallback) {
  try {
    return await read(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return fallback;
    throw error;
  }
}
/** @type {(path: string) => Promise<boolean>} */
export const exists = async path =>
  fs.access(path).then(
    () => true,
    error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
/** @type {(path: string, value: unknown) => Promise<void>} */
export const write = (path, value) => writeAtomicJson(path, value, 2, '\n');
export async function registry() {
  const defaults = await read(process.env.HOMEHUB_REGISTRY || join(runtime, 'apps.json'));
  const settings = await optional(join(data, 'homehub.json'), {});
  return runtimeRegistry(defaults, settings);
}
/** @type {(id: string, build: string) => string} */
export const codeDir = (id, build) => join(install, 'releases', id, build);
/** @type {(id: string, name: string) => string} */
export const generation = (id, name) => join(data, 'apps', id, name);
/** @type {(port: number | string) => string} */
export const local = port => 'http://127.0.0.1:' + port;
export async function ffprobePath() {
  if (process.env.CAMERA_FFPROBE) return process.env.CAMERA_FFPROBE;
  const pinned = join(runtime, 'ffprobe.exe');
  if (await exists(pinned)) return pinned;
  const bundled = join(install, 'tools', 'ffmpeg', 'bin', 'ffprobe.exe');
  return (await exists(bundled)) ? bundled : 'ffprobe.exe';
}
