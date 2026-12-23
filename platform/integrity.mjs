// @ts-check
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { write } from './paths.mjs';
import { isReleaseIdentity } from './release-contract.mts';
import { storageSegment, uniqueStorageName } from './storage-paths.mts';

/** @param {string} file */
export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** @param {string} manifest */
function metadataNames(manifest) {
  if (!storageSegment(manifest)) throw new Error('Invalid manifest path');
  return manifest === 'release.json' ? [manifest, 'release.json.p7s'] : [manifest];
}

// All consumers see the same Windows-portable file tree. Do not follow links,
// including the tree root; do not silently normalize a conflicting filename.
/** @param {string} root @param {string} [manifest] */
export async function fileList(root, manifest) {
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Invalid package directory');
  const metadata = manifest === undefined ? [] : metadataNames(manifest);
  /** @type {string[]} */
  const results = [];
  /** @param {string} path @param {string} prefix */
  async function walk(path, prefix) {
    /** @type {Set<string>} */
    const names = new Set();
    for (const file of await fs.readdir(path, { withFileTypes: true })) {
      if (!storageSegment(file.name) || file.isSymbolicLink()) throw new Error('Package contains an unsupported file');
      uniqueStorageName(names, file.name);
      if (!prefix) {
        const reserved = metadata.find(name => name.toUpperCase() === file.name.toUpperCase());
        if (reserved && (file.name !== reserved || !file.isFile())) throw new Error('Invalid manifest path');
      }
      const full = join(path, file.name);
      const name = prefix ? prefix + '/' + file.name : file.name;
      if (file.isDirectory()) await walk(full, name);
      else if (file.isFile()) results.push(name);
      else throw new Error('Package contains an unsupported file');
    }
  }
  await walk(root, '');
  return results.sort();
}

/** @param {string} root @param {string} manifest */
async function payloadFiles(root, manifest) {
  const metadata = metadataNames(manifest);
  return (await fileList(root, manifest)).filter(name => !metadata.includes(name));
}

/** @param {string} root @param {object} record @param {string} [manifest] */
export async function seal(root, record, manifest = 'release.json') {
  // Use a dictionary with no inherited properties: __proto__ is a legal name.
  /** @type {Record<string, string>} */
  const files = Object.create(null);
  for (const path of await payloadFiles(root, manifest)) files[path] = await sha256(join(root, path));
  const sealed = { ...record, files };
  await write(join(root, manifest), sealed);
  // Staged releases and backups must not be reported as sealed until the
  // published manifest and its payload have survived an independent readback.
  const expected = JSON.stringify(sealed);
  await verify(root, manifest, value => JSON.stringify(value) === expected);
}

/** @param {unknown} value */
function validHashes(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
  );
}

/**
 * `check` receives the parsed manifest before any of it is trusted.
 * @param {string} root
 * @param {string} manifest
 * @param {(record: any) => boolean} check
 * @param {(path: string, sha256: string) => unknown} [verifyPublisher]
 * @returns {Promise<any>}
 */
export async function verify(root, manifest, check, verifyPublisher) {
  metadataNames(manifest);
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Invalid package directory');
  const path = join(root, manifest);
  if (!(await fs.lstat(path)).isFile()) throw new Error('Invalid manifest path');
  // Parse the exact bytes that were authenticated, including unsigned development
  // manifests. Preserve support for the existing UTF-8 BOM convention.
  const bytes = await fs.readFile(path);
  if (verifyPublisher) await verifyPublisher(path, createHash('sha256').update(bytes).digest('hex'));
  const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!record || !check(record) || !validHashes(record.files)) throw new Error('Invalid manifest');
  const list = await payloadFiles(root, manifest);
  if (list.length !== Object.keys(record.files).length) throw new Error('Manifest file count mismatch');
  for (const file of list) {
    if (!Object.hasOwn(record.files, file) || (await sha256(join(root, file))) !== record.files[file]) {
      throw new Error('Package SHA256 verification failed');
    }
  }
  return record;
}

/**
 * @param {string} root
 * @param {string} id
 * @param {(path: string, sha256: string) => unknown} [verifyPublisher]
 */
export function release(root, id, verifyPublisher) {
  return verify(root, 'release.json', record => record.id === id && isReleaseIdentity(record), verifyPublisher);
}
