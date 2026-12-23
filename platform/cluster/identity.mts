import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { isUuid, jsonObject } from './control-plane.mts';

import { protect } from '../dpapi.mts';
export { protect } from '../dpapi.mts';

export function labProfilePath(profile: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(profile) || !process.env.LOCALAPPDATA)
    throw new Error('Invalid cluster lab profile');
  return join(process.env.LOCALAPPDATA, 'HomeHubClusterLab', profile);
}

export async function nodeIdentity(profile: string, binding: { origin: string; home: string }, create = false) {
  return readNodeIdentity(`${labProfilePath(profile)}.dpapi`, binding, create);
}

export async function readNodeIdentity(path: string, binding: { origin: string; home: string }, create = false) {
  const folder = dirname(path);
  let ciphertext = await fs.readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' && create) return null;
    if (error.code === 'ENOENT') throw new Error('Cluster identity has not been created');
    throw error;
  });
  if (ciphertext === null) {
    const { privateKey } = generateKeyPairSync('x25519');
    const key = privateKey.export({ format: 'der', type: 'pkcs8' });
    const identity = Buffer.from(
      JSON.stringify({
        version: 1,
        origin: binding.origin,
        home: binding.home,
        nodeId: randomUUID(),
        key: key.toString('base64'),
      }),
    );
    try {
      ciphertext = await protect('Protect', identity);
    } finally {
      identity.fill(0);
      key.fill(0);
    }
    await fs.mkdir(folder, { recursive: true });
    const temporary = join(folder, `${randomUUID()}.tmp`);
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(ciphertext);
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await fs.link(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        ciphertext = await fs.readFile(path);
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  if (!ciphertext.length || ciphertext.length > 4096) throw new Error('Invalid cluster identity file');
  const clear = await protect('Unprotect', ciphertext);
  try {
    const value = jsonObject(JSON.parse(clear.toString('utf8')));
    if (
      value.version !== 1 ||
      value.origin !== binding.origin ||
      value.home !== binding.home ||
      !isUuid(value.nodeId) ||
      typeof value.key !== 'string'
    )
      throw new Error('Cluster identity does not match this project and home');
    const key = Buffer.from(value.key, 'base64');
    try {
      const privateKey = createPrivateKey({ key, format: 'der', type: 'pkcs8' });
      const publicKey = createPublicKey(privateKey).export({ format: 'jwk' });
      if (publicKey.crv !== 'X25519' || !publicKey.x) throw new Error('Invalid cluster identity key');
      return { nodeId: value.nodeId, publicKey: Buffer.from(publicKey.x, 'base64url').toString('hex') };
    } finally {
      key.fill(0);
    }
  } finally {
    clear.fill(0);
  }
}
