import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { isUuid, jsonObject } from './control-plane.mts';

export async function protect(operation: 'Protect' | 'Unprotect', input: Buffer): Promise<Buffer<ArrayBuffer>> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('Cluster identity requires Windows DPAPI');
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `try { $result = [Security.Cryptography.ProtectedData]::${operation}($inputBytes, $null, 'CurrentUser'); ` +
      '[Console]::Out.Write([Convert]::ToBase64String($result)) } finally { ' +
      '[Array]::Clear($inputBytes, 0, $inputBytes.Length); if ($result) { [Array]::Clear($result, 0, $result.Length) } }',
  ].join('; ');
  const encoded = Buffer.from(input.toString('base64'), 'ascii');
  try {
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'buffer', windowsHide: true, timeout: 30000, maxBuffer: 16384,
      }, (error, stdout, stderr) => {
        stderr.fill(0);
        if (error) {
          stdout.fill(0);
          reject(new Error(error.killed ? 'The Windows DPAPI helper timed out' : 'Windows DPAPI could not process the cluster identity'));
        } else resolve(stdout);
      });
      child.stdin?.on('error', () => {
        child.kill(); // The callback handles the failure without exposing input or process output.
      });
      child.stdin?.end(encoded);
    });
    try { return Buffer.from(output.toString('ascii'), 'base64'); }
    finally { output.fill(0); }
  } finally {
    encoded.fill(0);
  }
}

export function labProfilePath(profile: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(profile) || !process.env.LOCALAPPDATA) throw new Error('Invalid cluster lab profile');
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
    const identity = Buffer.from(JSON.stringify({
      version: 1, origin: binding.origin, home: binding.home, nodeId: randomUUID(), key: key.toString('base64'),
    }));
    try { ciphertext = await protect('Protect', identity); }
    finally { identity.fill(0); key.fill(0); }
    await fs.mkdir(folder, { recursive: true });
    const temporary = join(folder, `${randomUUID()}.tmp`);
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      try { await file.writeFile(ciphertext); await file.sync(); }
      finally { await file.close(); }
      try { await fs.link(temporary, path); }
      catch (error) {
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
    if (value.version !== 1 || value.origin !== binding.origin || value.home !== binding.home ||
        !isUuid(value.nodeId) || typeof value.key !== 'string') throw new Error('Cluster identity does not match this project and home');
    const key = Buffer.from(value.key, 'base64');
    try {
      const privateKey = createPrivateKey({ key, format: 'der', type: 'pkcs8' });
      const publicKey = createPublicKey(privateKey).export({ format: 'jwk' });
      if (publicKey.crv !== 'X25519' || !publicKey.x) throw new Error('Invalid cluster identity key');
      return { nodeId: value.nodeId, publicKey: Buffer.from(publicKey.x, 'base64url').toString('hex') };
    } finally { key.fill(0); }
  } finally { clear.fill(0); }
}
