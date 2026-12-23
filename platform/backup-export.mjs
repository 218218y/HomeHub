// @ts-check
import { isBackupManifest } from './backup-contract.mts';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { safeId } from './paths.mjs';
import { sha256, verify } from './integrity.mjs';
import {
  archiveLimit,
  indexLimit,
  recordLimit,
  backupParts as components,
  validateBackupIndex,
} from './backup-index.mts';
import { convertTransferCredentials } from './transfer-data.mjs';

const magic = Buffer.from('HOMEHUB\x01');
const headerLength = magic.length + 16 + 12;
const tagLength = 16;
/** @typedef {(passphrase: Buffer, salt: Buffer, length: number, options: import('node:crypto').ScryptOptions) => Promise<Buffer>} KeyDerivation */
const derive = /** @type {KeyDerivation} */ (promisify(scrypt));
const options = { authTagLength: tagLength };

/** @typedef {import('./backup-index.mts').BackupIndex} BackupIndex */
/** @typedef {import('./backup-index.mts').BackupIndexEntry} BackupIndexEntry */
/** @typedef {{ id: string, hashes: Record<string, string> }} ExpectedArchive */
/** @typedef {import('./backup-contract.mts').BackupManifest & { files: Record<string, string> }} SealedManifest */
/** @typedef {import('./transfer-data.mjs').CredentialTransform} CredentialTransform */

/** @param {string} directory @param {string} id @returns {Promise<SealedManifest>} */
export function backupManifest(directory, id) {
  return verify(directory, 'backup.json', record => isBackupManifest(record, id));
}

/** @param {string} path @param {string} parent */
function within(path, parent) {
  const tail = relative(parent, path);
  return !tail || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep));
}

/** @param {unknown} path @returns {path is string} */
function physicalPath(path) {
  return (
    typeof path === 'string' &&
    isAbsolute(path) &&
    (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|\\\\[^?.\\/][^\\/]*[\\/][^\\/]+)/i.test(path))
  );
}

/** @param {Buffer} passphrase @param {Buffer} header */
async function key(passphrase, header) {
  if (!Buffer.isBuffer(passphrase) || passphrase.length < 16 || passphrase.length > 1024) {
    throw new Error('The backup passphrase must contain at least 16 UTF-8 bytes');
  }
  return derive(passphrase, header.subarray(magic.length, magic.length + 16), 32, {
    N: 2 ** 17,
    r: 8,
    p: 1,
    maxmem: 160 * 1024 ** 2,
  });
}

/**
 * @param {string} root
 * @param {string} [prefix]
 * @param {BackupIndexEntry[]} [entries]
 * @returns {Promise<BackupIndexEntry[]>}
 */
async function indexFiles(root, prefix = '', entries = []) {
  for (const entry of await fs.readdir(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    if (entries.length >= recordLimit) throw new Error('Backup has too many entries');
    const item = join(root, ...components(name));
    const stat = await fs.lstat(item);
    if (stat.isDirectory()) {
      entries.push({ name, kind: 'directory' });
      await indexFiles(root, name, entries);
    } else if (stat.isFile()) entries.push({ name, bytes: stat.size, kind: 'file' });
    else throw new Error('Backup contains an unsupported entry');
  }
  return entries;
}

/** @param {string} root @param {BackupIndex} index @param {Buffer} metadata */
async function* pack(root, index, metadata) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(metadata.length);
  yield length;
  yield metadata;
  for (const entry of index.entries) {
    if (entry.kind !== 'file') continue;
    const { name, bytes } = entry;
    let actual = 0;
    for await (const chunk of createReadStream(join(root, ...components(name)))) {
      actual += chunk.length;
      if (actual > bytes) throw new Error('Backup changed during export');
      yield chunk;
    }
    if (actual !== bytes) throw new Error('Backup changed during export');
  }
}

/**
 * Either extracts into `stage`, or with `expected` only compares hashes.
 * @param {AsyncIterable<Buffer>} stream
 * @param {string | null} stage
 * @param {ExpectedArchive} [expected]
 */
async function unpack(stream, stage, expected) {
  const chunks = stream[Symbol.asyncIterator]();
  /** @type {Buffer} */
  let pending = Buffer.alloc(0);
  /** @param {number} length @param {(chunk: Buffer) => unknown} accept */
  async function consume(length, accept) {
    while (length > 0) {
      if (!pending.length) {
        const next = await chunks.next();
        if (next.done) throw new Error('Incomplete backup archive');
        pending = next.value;
        continue;
      }
      const count = Math.min(pending.length, length);
      await accept(pending.subarray(0, count));
      pending = pending.subarray(count);
      length -= count;
    }
  }
  /** @param {number} length */
  async function read(length) {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    await consume(length, chunk => {
      offset += chunk.copy(buffer, offset);
    });
    return buffer;
  }
  const length = (await read(4)).readUInt32BE();
  if (!length || length > indexLimit) throw new Error('Invalid backup index length');
  const index = validateBackupIndex(JSON.parse((await read(length)).toString('utf8')));
  if (expected && index.id !== expected.id) throw new Error('Exported backup ID differs');
  const missing = new Set(expected && Object.keys(expected.hashes));
  for (const entry of index.entries) {
    const { name } = entry;
    if (expected) {
      if (entry.kind === 'directory') continue;
      const hash = createHash('sha256');
      await consume(entry.bytes, chunk => {
        hash.update(chunk);
      });
      if (!missing.delete(name) || hash.digest('hex') !== expected.hashes[name])
        throw new Error('Backup changed during export');
      continue;
    }
    if (stage === null) throw new Error('A backup cannot be extracted without a destination');
    const destination = join(stage, ...components(name));
    if (entry.kind === 'directory') await fs.mkdir(destination);
    else {
      const file = await fs.open(destination, 'wx', 0o600);
      try {
        await consume(entry.bytes, chunk => file.writeFile(chunk));
      } finally {
        await file.close();
      }
    }
  }
  if (missing.size) throw new Error('Exported backup is missing files');
  if (pending.length || !(await chunks.next()).done) throw new Error('Unexpected backup payload');
  return index.id;
}

/** @param {string} archive @param {Buffer} passphrase @param {string | null} stage @param {ExpectedArchive} [expected] */
async function decrypt(archive, passphrase, stage, expected) {
  const info = await fs.lstat(archive);
  if (!info.isFile() || info.size <= headerLength + tagLength || info.size > archiveLimit + indexLimit + 128) {
    throw new Error('Invalid backup archive size');
  }
  const file = await fs.open(archive, 'r');
  let secret;
  try {
    const header = Buffer.alloc(headerLength);
    const tag = Buffer.alloc(tagLength);
    if (
      (await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
      !magic.equals(header.subarray(0, magic.length)) ||
      (await file.read(tag, 0, tag.length, info.size - tag.length)).bytesRead !== tag.length
    )
      throw new Error('Invalid backup archive header');
    secret = await key(passphrase, header);
    const decipher = createDecipheriv('aes-256-gcm', secret, header.subarray(-12), options);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    const input = file.createReadStream({ start: headerLength, end: info.size - tagLength - 1, autoClose: false });
    return await pipeline(input, decipher, stream => unpack(stream, stage, expected));
  } finally {
    secret?.fill(0);
    await file.close();
  }
}

/** @param {string} path */
async function requireMissing(path) {
  const info = await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info) throw new Error('A backup already exists at the destination');
}

/**
 * @param {string} sourceRoot
 * @param {string} id
 * @param {string} directory
 * @param {readonly string[]} protectedPaths
 * @param {Buffer} passphrase
 * @param {CredentialTransform} [transform]
 */
export async function exportBackup(sourceRoot, id, directory, protectedPaths, passphrase, transform = undefined) {
  // Prepare a separate, sealed copy only for a device transfer. Normal backups are unchanged.
  if (!safeId(id)) throw new Error('Invalid backup ID');
  const manifest = await backupManifest(join(sourceRoot, id), id);
  if (manifest.format !== 3) return exportArchive(sourceRoot, id, directory, protectedPaths, passphrase, manifest);
  if (manifest.credentialState !== 'local') throw new Error('Invalid local transfer state');
  const stage = await fs.mkdtemp(join(sourceRoot, '.transfer-export-'));
  try {
    const copy = join(stage, id);
    await fs.cp(join(sourceRoot, id), copy, { recursive: true, force: false, errorOnExist: true });
    const verified = await backupManifest(copy, id);
    await convertTransferCredentials(copy, verified, 'portable', passphrase, transform);
    return await exportArchive(stage, id, directory, protectedPaths, passphrase);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

/**
 * @param {string} sourceRoot
 * @param {string} id
 * @param {string} directory
 * @param {readonly string[]} protectedPaths
 * @param {Buffer} passphrase
 * @param {SealedManifest} [verified]
 */
async function exportArchive(sourceRoot, id, directory, protectedPaths, passphrase, verified = undefined) {
  if (!safeId(id) || !physicalPath(directory))
    throw new Error('Use backup-export ID with an existing absolute destination directory');
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid backup destination directory');
  const root = await fs.realpath(directory);
  for (const folder of protectedPaths) {
    const protectedRoot = await fs.realpath(folder);
    if (within(root, protectedRoot) || within(protectedRoot, root)) throw new Error('Use a separate backup directory');
  }
  const source = join(sourceRoot, id);
  const backup = verified ?? (await backupManifest(source, id));
  if (backup.format === 3 && backup.credentialState !== 'portable') throw new Error('Invalid portable transfer state');
  const hash = await sha256(join(source, 'backup.json'));
  const index = validateBackupIndex({ id, entries: await indexFiles(source) });
  const metadata = Buffer.from(JSON.stringify(index));
  if (metadata.length > indexLimit) throw new Error('Backup index is too large');
  const target = join(root, id + '.hhbackup');
  const lock = target + '.writing';
  await fs.mkdir(lock);
  const temp = join(lock, 'archive.partial');
  let secret;
  try {
    await requireMissing(target);
    const header = Buffer.concat([magic, randomBytes(16), randomBytes(12)]);
    secret = await key(passphrase, header);
    const cipher = createCipheriv('aes-256-gcm', secret, header.subarray(-12), options);
    cipher.setAAD(header);
    await fs.writeFile(temp, header, { flag: 'wx', mode: 0o600 });
    await pipeline(Readable.from(pack(source, index, metadata)), cipher, createWriteStream(temp, { flags: 'a' }));
    const file = await fs.open(temp, 'a');
    try {
      await file.writeFile(cipher.getAuthTag());
      await file.sync();
    } finally {
      await file.close();
    }

    // Re-read the encrypted destination; compare authenticated plaintext by hash without writing a plaintext copy.
    await decrypt(temp, passphrase, null, { id, hashes: { ...backup.files, 'backup.json': hash } });
    await requireMissing(target);
    await fs.rename(temp, target);
    return {
      id,
      portable: backup.format === 2,
      ...(backup.format === 3 && { transfer: true }),
      encrypted: true,
      verified: true,
      file: id + '.hhbackup',
    };
  } finally {
    secret?.fill(0);
    await fs.rm(lock, { recursive: true, force: true });
  }
}

/**
 * @param {string} archive
 * @param {string} destination
 * @param {Buffer} passphrase
 * @param {CredentialTransform} [transform]
 * @param {boolean} [requireTransfer]
 */
export async function importBackup(archive, destination, passphrase, transform = undefined, requireTransfer = false) {
  if (!physicalPath(archive) || !archive.toLowerCase().endsWith('.hhbackup'))
    throw new Error('Choose an absolute .hhbackup path');
  await fs.mkdir(destination, { recursive: true });
  if (!(await fs.lstat(destination)).isDirectory()) throw new Error('Backup destination is not a regular directory');
  const stage = await fs.mkdtemp(join(destination, '.backup-import-'));
  try {
    const id = await decrypt(archive, passphrase, stage).catch(() => {
      throw new Error('Could not authenticate or read the encrypted backup');
    });
    const record = await backupManifest(stage, id);
    if (requireTransfer && record.format !== 3) throw new Error('This is a recovery backup, not a device transfer.');
    const target = join(destination, id);
    await requireMissing(target);
    if (record.format === 3) {
      if (record.credentialState !== 'portable') throw new Error('Invalid portable transfer state');
      await convertTransferCredentials(stage, record, 'local', passphrase, transform);
      await backupManifest(stage, id);
    }
    await fs.rename(stage, target);
    return {
      id,
      portable: record.format === 2,
      ...(record.format === 3 && { transfer: true, apps: record.apps.map(app => app.id) }),
      verified: true,
    };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
