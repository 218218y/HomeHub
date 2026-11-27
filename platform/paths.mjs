import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isAbsolute, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const runtime = fileURLToPath(new URL('.', import.meta.url));
export const install = resolve(process.env.HOMEHUB_INSTALL || join(process.env.LOCALAPPDATA, 'Programs', 'HomeHub'));
export const data = resolve(process.env.HOMEHUB_DATA || join(process.env.LOCALAPPDATA, 'HomeHub'));
export const pipe = '\\\\.\\pipe\\HomeHub-' + createHash('sha256').update(install.toLowerCase()).digest('hex').slice(0, 32);
export const stateDir = join(data, 'state');
export const read = async path => JSON.parse((await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
export async function optional(path, fallback) {
  try { return await read(path); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
export const exists = async path => fs.access(path).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
export async function write(path, value) {
  const temporary = path + '.' + crypto.randomUUID() + '.tmp';
  const file = await fs.open(temporary, 'wx');
  try {
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
    finally { await file.close(); }
    // On Windows an anti-virus scanner can briefly hold the destination open.
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, path); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  } finally { await fs.rm(temporary, { force: true }); }
}
export async function registry() {
  const defaults = await read(process.env.HOMEHUB_REGISTRY || join(runtime, 'apps.json'));
  const settings = await optional(join(data, 'homehub.json'), {});
  const overrides = settings.ports || {};
  const ports = { ...defaults.ports, ...overrides };
  const engine = settings.go2rtcExecutable;
  for (const spec of Object.values(defaults.apps)) {
    const names = [spec.database, ...(spec.persistent || [])].filter(Boolean);
    if (!Number.isSafeInteger(spec.dataSchema) || spec.dataSchema < 1 ||
        names.some(name => typeof name !== 'string' || !/^[\w-][\w.-]*$/.test(name) || name.endsWith('.')) ||
        new Set(names.map(name => name.toLowerCase())).size !== names.length ||
        (spec.requiredPersistent !== undefined && (!Array.isArray(spec.requiredPersistent) ||
          spec.requiredPersistent.some(name => !spec.persistent?.includes(name))))) {
      throw new Error('Invalid component data manifest');
    }
  }
  if ((engine !== undefined && (typeof engine !== 'string' || !isAbsolute(engine))) ||
      Object.keys(settings).some(key => key !== 'ports' && key !== 'go2rtcExecutable') ||
      Object.keys(overrides).some(key => !Object.hasOwn(defaults.ports, key)) ||
      Object.values(ports).some(port => !Number.isInteger(port) || port < 1024 || port > 65535) ||
      new Set(Object.values(ports)).size !== Object.keys(ports).length) {
    throw new Error('Invalid or conflicting HomeHub ports');
  }
  return { ...defaults, ports, go2rtc: { ...defaults.go2rtc, executable: engine } };
}
export const codeDir = (id, build) => join(install, 'releases', id, build);
export const generation = (id, name) => join(data, 'apps', id, name);
export const local = port => 'http://127.0.0.1:' + port;
export const safeId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export async function ffprobePath() {
  if (process.env.CAMERA_FFPROBE) return process.env.CAMERA_FFPROBE;
  const pinned = join(runtime, 'ffprobe.exe');
  if (await exists(pinned)) return pinned;
  const bundled = join(install, 'tools', 'ffmpeg', 'bin', 'ffprobe.exe');
  return await exists(bundled) ? bundled : 'ffprobe.exe';
}
