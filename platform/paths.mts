import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomicJson } from './atomic-json.mts';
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
/** Parsed JSON from disk. Its shape is unknown until the caller has checked it. */
export const read = async (path: string): Promise<unknown> =>
  JSON.parse((await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
export async function optional(path: string, fallback: unknown): Promise<unknown> {
  try {
    return await read(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return fallback;
    throw error;
  }
}
export const exists = async (path: string): Promise<boolean> =>
  fs.access(path).then(
    () => true,
    error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
export const write = (path: string, value: unknown): Promise<void> => writeAtomicJson(path, value, 2, '\n');
/** A write that a power cut stopped leaves its copy behind. No write takes an hour, so an older copy has no owner. */
export async function removeInterruptedWrites(directory: string, now = Date.now()): Promise<void> {
  const names = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    if (!/\.json\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(name)) continue;
    const path = join(directory, name);
    const written = await fs.lstat(path).catch(() => null);
    if (written?.isFile() && now - written.mtimeMs > 60 * 60_000) await fs.rm(path, { force: true });
  }
}
export async function registry() {
  const defaults = await read(process.env.HOMEHUB_REGISTRY || join(runtime, 'apps.json'));
  const settings = await optional(join(data, 'homehub.json'), {});
  return runtimeRegistry(defaults, settings);
}
export const codeDir = (id: string, build: string): string => join(install, 'releases', id, build);
export const generation = (id: string, name: string): string => join(data, 'apps', id, name);
export const local = (port: number | string): string => 'http://127.0.0.1:' + port;
export async function ffprobePath() {
  if (process.env.CAMERA_FFPROBE) return process.env.CAMERA_FFPROBE;
  const pinned = join(runtime, 'ffprobe.exe');
  if (await exists(pinned)) return pinned;
  const bundled = join(install, 'tools', 'ffmpeg', 'bin', 'ffprobe.exe');
  return (await exists(bundled)) ? bundled : 'ffprobe.exe';
}
