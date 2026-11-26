import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { exists } from './paths.mjs';
import { fileList } from './integrity.mjs';

const persistent = {
  camera: ['camera-addresses.json', 'camera-presentation.json', 'go2rtc.yaml'],
  dreame: ['session.dpapi', 'device', 'command-receipts', 'map-views', 'maintenance'],
};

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

export async function snapshotData(id, spec, source, target) {
  await fs.mkdir(target, { recursive: true });
  if (spec.database && await exists(join(source, spec.database))) {
    await snapshotDatabase(join(source, spec.database), join(target, spec.database));
  }
  for (const name of persistent[id] || []) {
    const path = join(source, name);
    if (!await exists(path)) continue;
    const item = await fs.lstat(path);
    if (item.isSymbolicLink()) throw new Error('Persistent data contains a symbolic link');
    if (item.isDirectory()) await fileList(path);
    await fs.cp(path, join(target, name), { recursive: true, errorOnExist: true, force: false });
  }
}

export function legacyCandidates(id) {
  const roots = {
    dreame: [[process.env.LOCALAPPDATA, 'DreameWebControl', 'session.dpapi']],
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
  return found;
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
