import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as createProbe } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { workspaceKey } from './config.mjs';

const parent = process.platform === 'win32' ? process.env.LOCALAPPDATA : homedir();
if (!parent) throw new Error('LOCALAPPDATA is required for HomeHub DEV state.');
const directory = join(parent, 'HomeHubDev', workspaceKey);
const sessionPath = join(directory, 'session.json');
const socketPath =
  process.platform === 'win32'
    ? '\\\\.\\pipe\\HomeHubDev-' + workspaceKey
    : process.platform === 'linux'
      ? '\0HomeHubDev-' + workspaceKey
      : join(directory, 'control.sock');

async function privateDirectory(child) {
  const base = await realpath(parent);
  for (const entry of [
    'HomeHubDev',
    join('HomeHubDev', workspaceKey),
    ...(child ? [join('HomeHubDev', workspaceKey, child)] : []),
  ]) {
    const path = join(base, entry);
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = await lstat(path);
    if (
      !stat.isDirectory() ||
      (await realpath(path).then(p =>
        process.platform === 'win32' ? p.toLowerCase() !== path.toLowerCase() : p !== path,
      )) ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))
    ) {
      throw new Error('HomeHub DEV state must be in a private directory without links.');
    }
  }
  return child ? join(directory, child) : directory;
}
export const sandboxDirectory = directory => privateDirectory('sandbox-' + directory);
export const viteCache = id => privateDirectory('vite-' + id);

const mac = (key, message) => createHmac('sha256', key).update(message).digest('hex');
const equal = (left, right) =>
  typeof left === 'string' &&
  /^[0-9a-f]{64}$/.test(left) &&
  timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

async function readSession() {
  try {
    const stat = await lstat(sessionPath);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) throw new Error('Invalid DEV session file.');
    await privateDirectory();
    const record = JSON.parse(await readFile(sessionPath, 'utf8'));
    if (
      record?.schema !== 1 ||
      !/^[0-9a-f]{32}$/.test(record.id ?? '') ||
      !/^[0-9a-f]{64}$/.test(record.key ?? '') ||
      (record.ports !== undefined &&
        (!Array.isArray(record.ports) ||
          record.ports.length > 32 ||
          record.ports.some(port => !Number.isInteger(port) || port < 1024 || port > 65535)))
    ) {
      throw new Error('Invalid DEV session file.');
    }
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// An unresponsive manager does not imply an unused port. Probe only the
// recorded local listeners and leave unrelated processes alone.
function assertUnclaimed(port) {
  return new Promise((resolve, reject) => {
    const probe = createProbe();
    probe.once('error', error =>
      reject(new Error('DEV recovery cannot verify release of port ' + port + ' (' + error.code + ').')),
    );
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () =>
      probe.close(error => (error ? reject(error) : resolve())),
    );
  });
}

export async function openControl({ status, stop, snapshot, ports = [] }) {
  await privateDirectory();
  const key = randomBytes(32).toString('hex');
  const id = randomBytes(16).toString('hex');
  const server = createServer({ requestTimeout: 5000, keepAliveTimeout: 100 }, async (req, res) => {
    const action =
      req.method === 'POST' && req.url === '/stop'
        ? 'stop'
        : req.method === 'POST' && req.url === '/snapshot/lighting'
          ? 'snapshot/lighting'
          : req.method === 'GET' && req.url === '/status'
            ? 'status'
            : null;
    const nonce = req.headers['x-homehub-nonce'];
    if (
      !action ||
      !/^[0-9a-f]{32}$/.test(nonce ?? '') ||
      !equal(req.headers['x-homehub-auth'], mac(key, id + action + nonce))
    ) {
      res.writeHead(403, { Connection: 'close' }).end();
      return;
    }
    let result;
    try {
      if (action === 'stop') result = await stop();
      else if (action === 'snapshot/lighting') result = await snapshot();
      else result = status();
    } catch (error) {
      result = { error: error.message };
    }
    const body = JSON.stringify(result);
    res.writeHead(result.error ? 500 : 200, {
      'Content-Type': 'application/json',
      Connection: 'close',
      'X-HomeHub-Proof': mac(key, id + action + nonce + body),
    });
    res.end(body);
  });
  server.setTimeout(30000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  }).catch(error => {
    if (error.code === 'EADDRINUSE') throw new Error('A DEV manager already owns this workspace. Run Dev.cmd status.');
    throw error;
  });
  const temporary = join(directory, 'session-' + id + '.tmp');
  try {
    const stale = await readSession();
    for (const port of new Set(stale?.ports)) await assertUnclaimed(port);
    await writeFile(temporary, JSON.stringify({ schema: 1, id, key, ports }), { flag: 'wx', mode: 0o600 });
    await rename(temporary, sessionPath);
  } catch (error) {
    server.close();
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return {
    id,
    async close() {
      // Retire the record while the listening handle still excludes another owner.
      try {
        await unlink(sessionPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally {
        await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      }
    },
  };
}

export async function runControl(action) {
  const record = await readSession();
  if (!record) return null;
  const { key, id } = record;
  const nonce = randomBytes(16).toString('hex');
  const payload = id + action + nonce;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: '/' + action,
        method: action === 'status' ? 'GET' : 'POST',
        signal: AbortSignal.timeout(action === 'status' ? 3000 : 28000),
        headers: { 'X-HomeHub-Nonce': nonce, 'X-HomeHub-Auth': mac(key, payload) },
      },
      async res => {
        try {
          let body = '';
          for await (const chunk of res.setEncoding('utf8')) {
            body += chunk;
            if (body.length > 64 * 1024) throw new Error('DEV manager returned an oversized response.');
          }
          if (!equal(res.headers['x-homehub-proof'], mac(key, payload + body)))
            throw new Error('DEV manager identity could not be verified.');
          const result = JSON.parse(body);
          if (res.statusCode !== 200) throw new Error(result.error);
          resolve(result);
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('error', error => {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) return reject(error);
      if (action !== 'status')
        return reject(new Error('DEV did not respond. Check Dev.cmd status and Dev.cmd recover.'));
      resolve({ sessionId: id, phase: 'recovery-required', ports: record.ports ?? [], reason: 'controlUnavailable' });
    });
    req.end();
  });
}
