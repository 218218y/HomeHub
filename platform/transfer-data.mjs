// @ts-check
// Data-only transfers are deliberately separate from disaster recovery and code rollback.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { protect } from './dpapi.mts';
import { seal } from './integrity.mjs';
import { isIP } from 'node:net';
import { readJsonRecord } from './camera-data-contract.mts';

import { transferComponents } from './backup-contract.mts';
export { transferComponents } from './backup-contract.mts';
const localName = 'camera-xiaomi.dpapi';
const portableName = 'camera-xiaomi.transfer';
const maximum = 1024 * 1024;
const magic = Buffer.from('HH-CAMERA-TRANSFER\x01');
const headerSize = magic.length + 16 + 12;
/** @typedef {(passphrase: Buffer, salt: Buffer, length: number, options: import('node:crypto').ScryptOptions) => Promise<Buffer>} KeyDerivation */
const derive = /** @type {KeyDerivation} */ (promisify(scrypt));
/** @typedef {(operation: 'Protect' | 'Unprotect', bytes: Buffer) => Promise<Buffer>} CredentialTransform */
/** @type {CredentialTransform} */
const dpapi = (operation, bytes) => protect(operation, bytes, 2 * 1024 * 1024);

/** @param {string} path @param {number} limit */
async function credentialFile(path, limit) {
  const stat = await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Error('Invalid Camera credential file');
  const bytes = await fs.readFile(path);
  if (!bytes.length || bytes.length > limit) throw new Error('Invalid Camera credential length');
  return bytes;
}

// Match the version-one protected Camera inventory contract. Preserve the exact
// original bytes, including optional freshness metadata, rather than reconstructing it.
/** @param {Buffer} clear */
function validateVault(clear) {
  const value = JSON.parse(clear.toString('utf8'));
  /** @param {any} item */
  const record = item => item !== null && typeof item === 'object' && !Array.isArray(item);
  /** @param {unknown} item */
  const nonempty = item => typeof item === 'string' && item.length > 0;
  if (
    !record(value) ||
    value.version !== 1 ||
    !Array.isArray(value.accounts) ||
    !value.accounts.length ||
    value.accounts.length > 16
  )
    throw new Error('Invalid Camera vault');
  const accounts = new Set(),
    channels = new Set();
  for (const account of value.accounts) {
    if (!record(account) || ![account.user, account.region, account.token].every(nonempty))
      throw new Error('Invalid Camera account');
    const identity = JSON.stringify([account.user, account.region]);
    if (accounts.has(identity)) throw new Error('Duplicate Camera account');
    accounts.add(identity);
    // Go permits a nil map on a valid account with no discovered channels.
    const inventory = account.channels ?? {};
    if (!record(inventory) || Object.keys(inventory).length > 1024) throw new Error('Invalid Camera inventory');
    for (const [name, channel] of Object.entries(inventory)) {
      if (
        !name ||
        channels.has(name) ||
        !record(channel) ||
        ![channel.did, channel.model].every(nonempty) ||
        !['0', '1'].includes(channel.lens) ||
        typeof channel.host !== 'string' ||
        !isIP(channel.host)
      )
        throw new Error('Invalid Camera channel');
      channels.add(name);
    }
  }
}

/** @param {Buffer} passphrase @param {Buffer} header */
async function key(passphrase, header) {
  if (!Buffer.isBuffer(passphrase) || passphrase.length < 16 || passphrase.length > 1024)
    throw new Error('Invalid transfer passphrase');
  return derive(passphrase, header.subarray(magic.length, magic.length + 16), 32, {
    N: 2 ** 17,
    r: 8,
    p: 1,
    maxmem: 160 * 1024 ** 2,
  });
}

// Bind the inner credential envelope to this specific authenticated backup and purpose.
/** @type {(header: Buffer, id: string) => Buffer} */
const aad = (header, id) => Buffer.concat([header, Buffer.from(id, 'ascii')]);
/** @param {Buffer} clear @param {Buffer} passphrase @param {string} id */
async function wrap(clear, passphrase, id) {
  if (!clear.length || clear.length > maximum - 4096) throw new Error('Invalid Camera vault size');
  const header = Buffer.concat([magic, randomBytes(16), randomBytes(12)]);
  const secret = await key(passphrase, header);
  try {
    const cipher = createCipheriv('aes-256-gcm', secret, header.subarray(-12));
    cipher.setAAD(aad(header, id));
    return Buffer.concat([header, cipher.update(clear), cipher.final(), cipher.getAuthTag()]);
  } finally {
    secret.fill(0);
  }
}
/** @param {Buffer} envelope @param {Buffer} passphrase @param {string} id */
async function unwrap(envelope, passphrase, id) {
  if (envelope.length <= headerSize + 16 || !magic.equals(envelope.subarray(0, magic.length)))
    throw new Error('Invalid Camera transfer envelope');
  const header = envelope.subarray(0, headerSize);
  const secret = await key(passphrase, header);
  let partial, final;
  try {
    const decipher = createDecipheriv('aes-256-gcm', secret, header.subarray(-12));
    decipher.setAAD(aad(header, id));
    decipher.setAuthTag(envelope.subarray(-16));
    partial = decipher.update(envelope.subarray(headerSize, -16));
    final = decipher.final(); // Never publish bytes before authentication completes.
    return Buffer.concat([partial, final]);
  } finally {
    partial?.fill(0);
    final?.fill(0);
    secret.fill(0);
  }
}

// Only called on an unpublished, verified copy. The clear vault never goes to disk.
/**
 * @param {string} root
 * @param {import('./backup-contract.mts').BackupManifest & { files?: unknown }} manifest
 * @param {'local' | 'portable'} to
 * @param {Buffer} passphrase
 * @param {CredentialTransform} [transform]
 */
export async function convertTransferCredentials(root, manifest, to, passphrase, transform = dpapi) {
  if (manifest.format !== 3 || !['local', 'portable'].includes(to) || manifest.credentialState === to)
    throw new Error('Invalid transfer state');
  if (manifest.apps.some(app => !transferComponents.includes(app.id)))
    throw new Error('Unsupported transfer component');
  if (manifest.apps.some(app => app.id === 'camera')) {
    const folder = join(root, 'camera');
    const exporting = to === 'portable';
    const inputPath = join(folder, exporting ? localName : portableName);
    const outputPath = join(folder, exporting ? portableName : localName);
    if (await credentialFile(outputPath, maximum + 128)) throw new Error('Unexpected duplicate Camera credential');
    const input = await credentialFile(inputPath, maximum + 128);
    if (input) {
      let clear, output;
      try {
        clear = exporting ? await transform('Unprotect', input) : await unwrap(input, passphrase, manifest.id);
        if (!clear.length || clear.length > maximum - 4096) throw new Error('Invalid Camera vault size');
        validateVault(clear);
        output = exporting ? await wrap(clear, passphrase, manifest.id) : await transform('Protect', clear);
        if (!output.length || output.length > maximum + (exporting ? 128 : 0))
          throw new Error('Invalid protected Camera vault');
        await fs.writeFile(outputPath, output, { flag: 'wx', mode: 0o600 });
        await fs.rm(inputPath);
      } catch {
        throw new Error(
          'Camera authorization could not be transferred. Check the originating Windows account and the transfer password.',
        );
      } finally {
        input.fill(0);
        clear?.fill(0);
        output?.fill(0);
      }
    }
  }
  const { files, ...metadata } = manifest;
  await seal(root, { ...metadata, credentialState: to }, 'backup.json');
}

// Keep device definitions, preferences and schedules, but never import a second
// active software scheduler or an in-flight device command. Only the staged DB is edited.
/** @param {string} directory */
export async function validateLocalCameraAuthorization(directory) {
  const input = await credentialFile(join(directory, localName), maximum);
  if (!input) return;
  let clear;
  try {
    clear = await dpapi('Unprotect', input);
    if (!clear.length || clear.length > maximum - 4096) throw new Error('Invalid Camera vault size');
    validateVault(clear);
  } catch {
    throw Object.assign(
      new Error(
        'Camera authorization cannot be opened by this Windows account. Import the encrypted transfer under the account that runs HomeHub.',
      ),
      { expose: true },
    );
  } finally {
    input.fill(0);
    clear?.fill(0);
  }
}

/** @param {string} id @param {string} directory */
export async function prepareTransferData(id, directory) {
  if (id === 'camera') {
    const journal = join(directory, 'camera-address-recovery.json');
    if (Object.keys(await readJsonRecord(journal)).length)
      throw Object.assign(new Error('Complete Camera address recovery before transferring devices.'), { expose: true });
    return;
  }
  if (id === 'dreame') {
    for (const name of ['command-receipts', 'voice-attempts', 'session.dpapi', 'session.dpapi.revoked'])
      await fs.rm(join(directory, name), { recursive: true, force: true });
    return;
  }
  if (!['climate', 'lighting', 'switcher', 'aircare'].includes(id)) throw new Error('Unsupported transfer component');
  const db = new DatabaseSync(join(directory, id + '.sqlite3'));
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (id === 'climate' || id === 'lighting') {
        const lighting = id === 'lighting';
        const rows = db
          .prepare(
            lighting ? "SELECT id,data AS body FROM records WHERE kind='schedules'" : 'SELECT id,body FROM schedules',
          )
          .all();
        const update = db.prepare(
          lighting
            ? "UPDATE records SET data=? WHERE kind='schedules' AND id=?"
            : 'UPDATE schedules SET body=? WHERE id=?',
        );
        for (const row of rows) {
          if (typeof row.body !== 'string' || row.id === undefined) throw new Error('Invalid schedule definition');
          const item = JSON.parse(row.body);
          if (
            !item ||
            typeof item !== 'object' ||
            typeof item.enabled !== 'boolean' ||
            (lighting && (!item.form || typeof item.form.enabled !== 'boolean'))
          )
            throw new Error('Invalid schedule definition');
          item.enabled = false;
          if (lighting) item.form.enabled = false;
          item.cursor = Date.now() / 1000;
          item.revision = randomUUID();
          item.skip = null;
          update.run(JSON.stringify(item), row.id);
        }
        db.exec(
          lighting
            ? "DELETE FROM records WHERE kind='history' OR (kind='settings' AND id='last_state')"
            : 'DELETE FROM history',
        );
      } else if (id === 'switcher') db.exec('DELETE FROM events');
      else {
        // AirCare credentials are external to the versioned database. Never reuse
        // source references (even if importing on the source PC); reconnect explicitly.
        for (const table of ['devices', 'pending_imports']) {
          const update = db.prepare(`UPDATE ${table} SET credential=? WHERE id=?`);
          for (const row of db.prepare(`SELECT id FROM ${table}`).all()) {
            if (row.id === undefined) throw new Error('Invalid device record');
            update.run(randomUUID().replaceAll('-', ''), row.id);
          }
        }
        db.exec('DELETE FROM samples');
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
