// @ts-check
import { constants, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { exists } from './paths.mjs';
import { fileList, sha256 } from './integrity.mjs';
import { retryFileAccess } from './atomic-json.mjs';

/** @typedef {import('./schema-contract.mts').SnapshotSpec} SnapshotSpec */
/** @typedef {import('./data-migrations.mts').DataTransform} DataTransform */
/** @typedef {import('node:fs').BigIntStats} BigIntStats */
/** @typedef {{ name: string, directory: boolean, stamp: string }} InventoryItem */

/** @param {string} path */
export function databaseOk(path) {
  const database = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const result = database.prepare('PRAGMA integrity_check').all();
    return result.length === 1 && result[0]?.integrity_check === 'ok';
  } finally {
    database.close();
  }
}

/** @param {string} source @param {string} destination */
async function snapshotDatabase(source, destination) {
  const database = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try {
    await backup(database, destination);
  } finally {
    database.close();
  }
  // The backup API copies WAL mode from the source. Normalize only the staged
  // copy so integrity checks and portable archives need no WAL or SHM files.
  const staged = new DatabaseSync(destination, { timeout: 5000 });
  try {
    if (staged.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
      throw new Error('SQLite snapshot could not leave WAL mode');
    }
  } finally {
    staged.close();
  }
  if (!databaseOk(destination)) throw new Error('SQLite integrity check failed');
}

/**
 * @param {SnapshotSpec} spec
 * @param {string} source
 * @param {string} target
 * @param {DataTransform} [validate]
 * @returns {Promise<void>}
 */
export async function snapshotData(spec, source, target, validate) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await copySnapshot(spec, source, target, validate);
    } catch (error) {
      if (errorCode(error) !== 'SNAPSHOT_CHANGED' || attempt >= 2) throw error;
      await delay(100 * (attempt + 1));
    }
  }
}

/** @param {unknown} error */
function errorCode(error) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/**
 * @param {SnapshotSpec} spec
 * @param {string} directory
 * @param {DataTransform} [validate]
 */
export async function validateSnapshot(spec, directory, validate) {
  for (const name of [...(spec.database ? [spec.database] : []), ...(spec.requiredPersistent || [])]) {
    if (!(await snapshotStat(join(directory, name)))?.isFile())
      throw missingData('A required component file is missing after migration.');
  }
  if (spec.database) {
    try {
      if (!databaseOk(join(directory, spec.database))) throw new Error('SQLite integrity check failed');
    } catch (cause) {
      throw Object.assign(new Error('The candidate SQLite database failed integrity validation.', { cause }), {
        code: 'SNAPSHOT_CONTENT_INVALID',
        expose: true,
      });
    }
  }
  await validateContent(directory, validate);
}

/** @param {string} directory @param {DataTransform} [validate] */
async function validateContent(directory, validate) {
  try {
    await validate?.(directory);
  } catch (cause) {
    throw Object.assign(new Error('The component data failed validation.', { cause }), {
      code: 'SNAPSHOT_CONTENT_INVALID',
      expose: true,
    });
  }
}

/** @param {SnapshotSpec} spec @param {string} source @param {string} target @param {DataTransform} [validate] */
async function copySnapshot(spec, source, target, validate) {
  const sourceInfo = await snapshotStat(source);
  if (!sourceInfo?.isDirectory()) throw missingData('The component data directory is missing or invalid.');
  const names = spec.persistent || [];
  const databasePath = spec.database ? join(source, spec.database) : null;
  const database = databasePath ? await snapshotStat(databasePath) : null;
  if (databasePath && !database?.isFile()) throw missingData('The required component database is missing or invalid.');
  if (await snapshotStat(target)) throw new Error('Snapshot destination already exists');
  await fs.mkdir(dirname(target), { recursive: true });
  const stage = await fs.mkdtemp(join(dirname(target), '.snapshot-'));
  let published = false;
  try {
    const before = await inventory(source, names);
    if ((spec.requiredPersistent || []).some(name => !before.some(item => item.name === name && !item.directory))) {
      throw missingData('A required component data file is missing or invalid.');
    }
    for (const item of before) {
      const destination = join(stage, item.name);
      if (item.directory) await fs.mkdir(destination);
      else await retryFileAccess(() => fs.copyFile(join(source, item.name), destination, constants.COPYFILE_EXCL));
    }
    if (databasePath && spec.database) await snapshotDatabase(databasePath, join(stage, spec.database));
    const after = await inventory(source, names);
    if (!sameInventory(before, after)) throw newSnapshotChange();
    for (const { name, directory } of after) {
      if (
        !directory &&
        (await retryFileAccess(() => sha256(join(stage, name)))) !==
          (await retryFileAccess(() => sha256(join(source, name))))
      )
        throw newSnapshotChange();
    }
    if (
      !sameInventory(after, await inventory(source, names)) ||
      !sameFile(sourceInfo, await snapshotStat(source)) ||
      (databasePath && database && !sameFile(database, await snapshotStat(databasePath)))
    )
      throw newSnapshotChange();
    await validateContent(stage, validate);
    if (await snapshotStat(target)) throw new Error('Snapshot destination already exists');
    await retryFileAccess(() => fs.rename(stage, target));
    published = true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') throw newSnapshotChange();
    throw error;
  } finally {
    if (!published) await fs.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

/** @param {string} path @returns {Promise<BigIntStats | null>} */
async function snapshotStat(path) {
  return retryFileAccess(() => fs.lstat(path, { bigint: true })).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

/** @param {BigIntStats} left @param {BigIntStats | null} right */
function sameFile(left, right) {
  return right && left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

/** @param {string} message */
function missingData(message) {
  return Object.assign(new Error(message), { code: 'SNAPSHOT_SOURCE_INVALID', expose: true });
}

function newSnapshotChange() {
  return Object.assign(
    new Error('Persistent files changed during the snapshot. Retry after the current action completes.'),
    { code: 'SNAPSHOT_CHANGED', expose: true },
  );
}

/** @param {InventoryItem[]} left @param {InventoryItem[]} right */
function sameInventory(left, right) {
  return (
    left.length === right.length &&
    left.every((item, index) => item.name === right[index]?.name && item.stamp === right[index]?.stamp)
  );
}

/** @param {string} source @param {readonly string[]} roots */
async function inventory(source, roots) {
  /** @type {InventoryItem[]} */
  const items = [];
  /** @param {string} name @returns {Promise<void>} */
  async function visit(name, optional = false) {
    const path = join(source, name);
    const stat = await retryFileAccess(() => fs.lstat(path, { bigint: true })).catch(error => {
      if (!optional || error.code !== 'ENOENT') throw error;
    });
    if (!stat) return;
    const directory = stat.isDirectory();
    if (!directory && !stat.isFile()) throw new Error('Persistent data contains an unsupported entry');
    items.push({ name, directory, stamp: [directory, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') });
    if (directory) {
      for (const child of (await retryFileAccess(() => fs.readdir(path))).sort()) {
        if (child.includes(':')) throw new Error('Persistent data contains an unsupported name');
        await visit(join(name, child));
      }
    }
  }
  for (const name of roots) await visit(name, true);
  return items;
}

/** @param {string} id */
export function legacyCandidates(id) {
  /** @type {Record<string, [string | undefined, string, string][]>} */
  const roots = {
    dreame: [
      [process.env.LOCALAPPDATA, 'DreameWebControl', 'session.dpapi'],
      [process.env.LOCALAPPDATA, 'DreameWebControl', 'room-shortcuts'],
    ],
    climate: [
      [process.env.LOCALAPPDATA, 'TadiranSmartClimate', 'climate.sqlite3'],
      [process.env.ProgramData, 'TadiranSmartClimate', 'climate.sqlite3'],
    ],
    lighting: [
      [process.env.LOCALAPPDATA, 'YeelightDiagnostics', 'lighting.sqlite3'],
      [process.env.ProgramData, 'HomeLighting', 'lighting.sqlite3'],
    ],
    switcher: [[process.env.LOCALAPPDATA, 'SwitcherLocal', 'switcher.sqlite3']],
  };
  return (roots[id] || []).flatMap(([root, folder, marker]) =>
    root ? [{ directory: join(root, folder), marker }] : [],
  );
}

/** @param {string} id */
export async function legacySource(id) {
  /** @type {string[]} */
  const found = [];
  for (const candidate of legacyCandidates(id)) {
    if (await exists(join(candidate.directory, candidate.marker))) found.push(candidate.directory);
  }
  return [...new Set(found)];
}

/** @param {string} directory */
export async function shortcutFiles(directory) {
  const root = join(directory, 'room-shortcuts');
  if (!(await exists(root))) return [];
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Invalid Dreame shortcut directory');
  return (await fileList(root)).filter(file => /^[a-f0-9-]{36}\/-?\d+\.json$/.test(file));
}

/** @param {string} source @param {string} target @param {readonly string[]} files */
export async function recoverShortcuts(source, target, files) {
  let copied = 0;
  for (const file of files) {
    const destination = join(target, 'room-shortcuts', file);
    if (await exists(destination)) continue;
    const origin = join(source, 'room-shortcuts', file);
    const bytes = await fs.readFile(origin);
    if (bytes.length > 32768 || !Array.isArray(JSON.parse(bytes.toString('utf8'))))
      throw new Error('Invalid Dreame shortcut file');
    await fs.mkdir(join(destination, '..'), { recursive: true });
    await fs.writeFile(destination, bytes, { flag: 'wx' });
    copied++;
  }
  return copied;
}

/** @param {string} directory @param {Pick<import('./runtime-contract.mts').Registry['ports'], 'go2rtc' | 'rtsp' | 'webrtc'>} ports */
export async function ensureCameraConfig(directory, ports) {
  const config = join(directory, 'go2rtc.yaml');
  const localConfig = join(directory, 'homehub-listeners.json');
  if (!(await exists(config))) await fs.writeFile(config, 'streams: {}\n', { flag: 'wx' });
  await fs.writeFile(
    localConfig,
    JSON.stringify({
      api: { listen: '127.0.0.1:' + ports.go2rtc },
      rtsp: { listen: '127.0.0.1:' + ports.rtsp },
      webrtc: { listen: '127.0.0.1:' + ports.webrtc, candidates: ['127.0.0.1:' + ports.webrtc] },
      log: { level: 'error' },
    }),
  );
  return { config, localConfig };
}
