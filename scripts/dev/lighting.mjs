import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, watch } from 'node:fs';
import { get } from 'node:http';
import { lstat, mkdir, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { root } from './config.mjs';
import { sandboxDirectory } from './control.mjs';

const exec = promisify(execFile);
const settings = { windowsHide: true, cwd: root };

export function sandboxApi(path) {
  return path === '/health' || path === '/api/events' || path.startsWith('/api/lighting/');
}

export async function startLightingSandbox(component, python, { workspace = root, profile = 'lighting-' + component.port, register } = {}) {
  const source = join(workspace, 'apps/lighting');
  const shared = join(workspace, 'shared/python/local_home/local_home');
  const entry = join(workspace, 'scripts/dev/lighting_sandbox.py');
  if (!python) throw new Error('Start Lighting Sandbox through Dev.cmd to prepare its isolated Python environment.');
  const directory = await sandboxDirectory(profile);
  const data = join(directory, 'lighting.sqlite3');
  for (const file of ['lighting.sqlite3', 'lighting.sqlite3-wal', 'lighting.sqlite3-shm', 'lighting.sqlite3.lock', 'index.html']) {
    const stat = await lstat(join(directory, file)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Lighting Sandbox requires private regular data files.');
  }
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>HomeHub Lighting session bootstrap</title>');
  const key = randomBytes(32).toString('hex');
  const cookieName = 'homehub_dev_lighting_' + component.port;
  const host = '127.0.0.1:' + component.port;
  const target = 'http://127.0.0.1:' + component.backendPort;
  const headers = { Host: host, 'X-HomeHub-Dev-Proxy': key };
  const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const watchers = [];
  let running, phase = 'starting', closed = false, timer, rebuild, pending = false;
  let reason = null;
  let saving;

  function snapshot() { return { phase, reason, pid: running && !running.ended ? running.child.pid : null, port: component.backendPort }; }
  function request(path) {
    return new Promise((resolve, reject) => {
      const req = get(target + path, { headers, signal: AbortSignal.timeout(1500) }, async res => {
        try {
          let body = '';
          for await (const chunk of res.setEncoding('utf8')) body += chunk;
          resolve({ ok: res.statusCode === 200, cookies: res.headers['set-cookie'] || [], body });
        } catch (error) { reject(error); }
      });
      req.once('error', reject);
    });
  }
  async function stopChild() {
    const process = running;
    if (!process) return;
    process.child.stdin.end();
    if (!await Promise.race([process.exited.then(() => true), sleep(6000, false, { ref: false })])) {
      process.child.kill();
      if (!await Promise.race([process.exited.then(() => true), sleep(2000, false, { ref: false })])) {
        throw new Error('Lighting Sandbox did not exit.');
      }
    }
    if (running === process) running = null;
  }

  async function launch() {
    const child = spawn(python, ['-I', '-B', '-X', 'pycache_prefix=' + join(directory, 'pycache'), entry,
      String(component.port), String(component.backendPort), data, directory], {
      ...settings, env: { ...env, HOMEHUB_DEV_PROXY_KEY: key }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const process = { child, ended: false, error: '', listening: false };
    let readyLine = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      readyLine = (readyLine + chunk).slice(-256);
      if (readyLine.includes('homehub-lighting-listening\r\n') || readyLine.includes('homehub-lighting-listening\n')) process.listening = true;
    });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', chunk => { process.error = (process.error + chunk).slice(-4000); });
    process.exited = new Promise(resolve => {
      const end = () => {
        process.ended = true;
        if (running === process && phase === 'ready') {
          phase = 'error';
          reason = 'Lighting Sandbox exited.';
        }
        resolve();
      };
      child.once('close', end);
      child.once('error', error => { process.error = error.message; });
    });
    running = process;
    const deadline = Date.now() + 12000;
    while (!closed && !process.ended && Date.now() < deadline) {
      const health = process.listening && await request('/health').then(async res => {
        const body = JSON.parse(res.body);
        return res.ok && body.service === 'lighting-diagnostics' && body.running && !body.preflight;
      }).catch(() => false);
      if (health && !process.ended) return;
      await sleep(125);
    }
    if (!closed) throw new Error(process.error || 'Lighting Sandbox readiness timed out.');
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = true;
      if (!rebuild) rebuild = reload().finally(() => { rebuild = null; });
    }, 250);
  }
  async function reload() {
    while (pending && !closed) {
      pending = false;
      phase = 'rebuilding';
      try {
        const files = [entry, ...(await readdir(source)).filter(file => file.endsWith('.py')).map(file => join(source, file)),
          ...(await readdir(shared, { recursive: true })).filter(file => file.endsWith('.py')).map(file => join(shared, file))];
        await exec(python, ['-I', '-S', '-B', '-c',
          'import sys; [compile(open(p, "rb").read(), p, "exec") for p in sys.argv[1:]]', ...files],
        { ...settings, env, timeout: 7000 });
        await stopChild();
        if (closed) return;
        await launch();
        if (!closed) { phase = 'ready'; reason = null; }
      } catch (error) {
        phase = 'error';
        reason = 'Lighting Sandbox source reload failed.';
        console.error(reason + '\n' + (error.stderr || error.message));
      }
    }
  }

  async function close() {
    if (!closed) {
      closed = true;
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
    }
    await rebuild;
    await saving?.catch(() => {});
    await stopChild();
  }
  register?.({ close });
  try {
    await launch();
    phase = 'ready';
    for (const [directory, recursive] of [[source, false], [shared, true], [join(workspace, 'scripts/dev'), false]]) {
      const watcher = watch(directory, { recursive }, (_event, file) => {
        if (file?.endsWith('.py') && (directory !== join(workspace, 'scripts/dev') || file === 'lighting_sandbox.py')) schedule();
      });
      watcher.on('error', error => {
        console.error(error.message);
        phase = 'error';
        reason = 'Lighting Sandbox source watcher failed.';
        void close().catch(error => {
          phase = 'recovery-required';
          console.error(error);
        });
      });
      watchers.push(watcher);
    }
  } catch (error) {
    if (!register) await close();
    throw error;
  }

  const routes = ['^/api/lighting/', '^/api/events$', '^/health$'];
  const proxy = Object.fromEntries(routes.map(pattern => [pattern, {
    target, ws: pattern === '^/api/events$', proxyTimeout: 12000,
    bypass(req, res) {
      if (!res && (req.headers.host !== host || req.headers.origin !== component.origin || req.headers['sec-websocket-protocol'])) return false;
      if (phase !== 'ready') {
        if (!res) return false;
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ detail: 'sandboxUnavailable' }));
        return req.url;
      }
      const cookies = (req.headers.cookie || '').split(';').map(value => value.trim()).filter(value => value.startsWith(cookieName + '='));
      if (cookies.length === 1) req.headers.cookie = cookies[0];
      else delete req.headers.cookie;
      delete req.headers.authorization;
      req.headers['x-homehub-dev-proxy'] = key;
    },
  }]));
  async function bootstrap() {
    if (phase !== 'ready') return null;
    try {
      const response = await request('/');
      const { cookies } = response;
      return response.ok && cookies.length === 1 && cookies[0].startsWith(cookieName + '=') ? cookies[0] : null;
    } catch { return null; }
  }
  async function saveSnapshot() {
    if (closed || phase !== 'ready' || saving) throw new Error('Lighting Sandbox must be ready and idle to make a snapshot.');
    saving = (async () => {
      const createdAt = new Date().toISOString();
      const name = createdAt.replace(/[:.]/g, '-') + '-' + randomUUID();
      const folder = await sandboxDirectory(profile + '-snapshots');
      const staging = join(folder, '.' + name);
      const destination = join(folder, name);
      await mkdir(staging);
      const candidate = join(staging, 'lighting.sqlite3');
      const metadata = join(staging, 'snapshot.json');
      try {
        const stat = await lstat(data);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Lighting Sandbox DB must be a private regular file.');
        await exec(python, ['-I', '-S', '-B', '-c',
          'import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); from local_home.backup import backup_database; backup_database(Path(sys.argv[2]), Path(sys.argv[3]))',
          join(workspace, 'shared/python/local_home'), data, candidate], { ...settings, env, timeout: 12000 });
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(candidate)) hash.update(chunk);
        await writeFile(metadata, JSON.stringify({ schema: 1, component: 'lighting', mode: 'sandbox', createdAt,
          database: 'lighting.sqlite3', sha256: hash.digest('hex') }, null, 2) + '\n', { flag: 'wx' });
        await rename(staging, destination);
        return { path: destination };
      } catch (error) {
        for (const file of [metadata, candidate]) await unlink(file).catch(() => {});
        await rmdir(staging).catch(() => {});
        throw error;
      }
    })();
    try { return await saving; } finally { saving = null; }
  }

  return { bootstrap, close, proxy, snapshot, saveSnapshot };
}
