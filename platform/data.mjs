import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { exists } from './paths.mjs';
import { fileList } from './integrity.mjs';

export function databaseOk(path) {
  const database = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const result = database.prepare('PRAGMA integrity_check').all();
    return result.length === 1 && result[0].integrity_check === 'ok';
  } finally { database.close(); }
}

async function snapshotDatabase(source, destination) {
  const database = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try { await backup(database, destination); }
  finally { database.close(); }
  if (!databaseOk(destination)) throw new Error('SQLite integrity check failed');
}

export async function snapshotData(spec, source, target) {
  await fs.mkdir(target, { recursive: true });
  for (const name of [spec.database, ...(spec.persistent || [])].filter(Boolean)) {
    const path = join(source, name);
    const item = await fs.lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!item) continue;
    if (item.isSymbolicLink()) throw new Error('Persistent data contains a symbolic link');
    if (name === spec.database) await snapshotDatabase(path, join(target, name));
    else {
      if (item.isDirectory()) await fileList(path);
      await fs.cp(path, join(target, name), { recursive: true, errorOnExist: true, force: false });
    }
  }
}

export function legacyCandidates(id) {
  const roots = {
    dreame: [[process.env.LOCALAPPDATA, 'DreameWebControl', 'session.dpapi'],
             [process.env.LOCALAPPDATA, 'DreameWebControl', 'room-shortcuts']],
    climate: [[process.env.LOCALAPPDATA, 'TadiranSmartClimate', 'climate.sqlite3'],
              [process.env.ProgramData, 'TadiranSmartClimate', 'climate.sqlite3']],
    lighting: [[process.env.LOCALAPPDATA, 'YeelightDiagnostics', 'lighting.sqlite3'],
               [process.env.ProgramData, 'HomeLighting', 'lighting.sqlite3']],
    switcher: [[process.env.LOCALAPPDATA, 'SwitcherLocal', 'switcher.sqlite3']],
  };
  return (roots[id] || []).filter(([root]) => root).map(([root, folder, marker]) =>
    ({ directory: join(root, folder), marker }));
}

export async function legacySource(id) {
  const found = [];
  for (const candidate of legacyCandidates(id)) {
    if (await exists(join(candidate.directory, candidate.marker))) found.push(candidate.directory);
  }
  return [...new Set(found)];
}

export async function shortcutFiles(directory) {
  const root = join(directory, 'room-shortcuts');
  if (!await exists(root)) return [];
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Invalid Dreame shortcut directory');
  return (await fileList(root)).filter(file => /^[a-f0-9-]{36}\/-?\d+\.json$/.test(file));
}

export async function recoverShortcuts(source, target, files) {
  let copied = 0;
  for (const file of files) {
    const destination = join(target, 'room-shortcuts', file);
    if (await exists(destination)) continue;
    const origin = join(source, 'room-shortcuts', file);
    const bytes = await fs.readFile(origin);
    if (bytes.length > 32768 || !Array.isArray(JSON.parse(bytes))) throw new Error('Invalid Dreame shortcut file');
    await fs.mkdir(join(destination, '..'), { recursive: true });
    await fs.writeFile(destination, bytes, { flag: 'wx' });
    copied++;
  }
  return copied;
}

export async function ensureCameraConfig(directory, ports) {
  const config = join(directory, 'go2rtc.yaml');
  const localConfig = join(directory, 'homehub-listeners.json');
  if (!await exists(config)) await fs.writeFile(config, 'streams: {}\n', { flag: 'wx' });
  await fs.writeFile(localConfig, JSON.stringify({
    api: { listen: '127.0.0.1:' + ports.go2rtc },
    rtsp: { listen: '127.0.0.1:' + ports.rtsp },
    webrtc: { listen: '127.0.0.1:' + ports.webrtc, candidates: ['127.0.0.1:' + ports.webrtc] },
    log: { level: 'error' },
  }));
  return { config, localConfig };
}
