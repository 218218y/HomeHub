import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { lstat, mkdir, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { hasCode } from '../error-code.mts';
import { root } from './config.mts';
import type { DevComponent } from './config.mts';
import { sandboxDirectory } from './control.mts';
import type { BackendStatus } from './control.mts';
import type { Resource } from './resources.mts';
import { windowsChildHost } from './child-host.mts';
import { loopbackBackend } from './loopback-backend.mts';

const exec = promisify(execFile);
const settings = { windowsHide: true, cwd: root };

type SandboxOptions = { workspace?: string; profile?: string; register?: (resource: Resource) => void };
/** One run of the Python backend. */
type Run = {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  ended: boolean;
  error: string;
  listening: boolean;
  exited: Promise<void>;
};
export type LightingSandbox = Awaited<ReturnType<typeof startLightingSandbox>>;

export async function startLightingSandbox(
  component: DevComponent,
  interpreter: string | undefined,
  { workspace = root, profile = 'lighting-' + component.port, register }: SandboxOptions = {},
) {
  const source = join(workspace, 'apps/lighting');
  const shared = join(workspace, 'shared/python/local_home/local_home');
  const entry = join(workspace, 'scripts/dev/lighting_sandbox.py');
  if (!interpreter)
    throw new Error('Start Lighting Sandbox through Dev.cmd to prepare its isolated Python environment.');
  const python: string = interpreter;
  const hostExecutable = process.platform === 'win32' ? await windowsChildHost() : null;
  const directory = await sandboxDirectory(profile);
  const data = join(directory, 'lighting.sqlite3');
  for (const file of [
    'lighting.sqlite3',
    'lighting.sqlite3-wal',
    'lighting.sqlite3-shm',
    'lighting.sqlite3.lock',
    'index.html',
  ]) {
    const stat = await lstat(join(directory, file)).catch(error => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1))
      throw new Error('Lighting Sandbox requires private regular data files.');
  }
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>HomeHub Lighting session bootstrap</title>');
  const env = Object.fromEntries(
    ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter(name => process.env[name]).map(name => [name, process.env[name]]),
  );
  const watchers: FSWatcher[] = [];
  let running: Run | null = null;
  let phase: string = 'starting';
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let rebuild: Promise<void> | null = null;
  let pending = false;
  let reason: string | null = null;
  let saving: Promise<{ path: string }> | null = null;
  let generation = 0;
  let lastReadyAt: string | null = null;
  const transport = loopbackBackend(component, {
    routes: [{ path: '/api/lighting/', prefix: true }, { path: '/api/events', ws: true }, { path: '/health' }],
    cookieName: 'homehub_dev_lighting_' + component.port,
    ready: () => phase === 'ready',
  });

  function snapshot(): BackendStatus {
    return {
      phase,
      reason,
      generation,
      lastReadyAt,
      pid: running && !running.ended ? running.child.pid : null,
      port: component.backendPort,
    };
  }
  async function stopChild() {
    const process = running;
    if (!process) return;
    process.child.stdin.end();
    if (!(await Promise.race([process.exited.then(() => true), sleep(8000, false, { ref: false })]))) {
      process.child.kill();
      if (!(await Promise.race([process.exited.then(() => true), sleep(2000, false, { ref: false })]))) {
        throw new Error('Lighting Sandbox did not exit.');
      }
    }
    if (running === process) running = null;
  }

  async function launch() {
    generation++;
    const args = ['-I', '-B', entry, String(component.port), String(component.backendPort), data, directory];
    const child = spawn(hostExecutable ?? python, hostExecutable ? [python, ...args] : args, {
      ...settings,
      env: { ...env, HOMEHUB_DEV_PROXY_KEY: transport.key },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const process: Run = { child, ended: false, error: '', listening: false, exited: Promise.resolve() };
    let readyLine = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      readyLine = (readyLine + chunk).slice(-256);
      if (readyLine.includes('homehub-lighting-listening\r\n') || readyLine.includes('homehub-lighting-listening\n'))
        process.listening = true;
    });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      process.error = (process.error + chunk).slice(-4000);
    });
    process.exited = new Promise<void>(resolve => {
      const end = () => {
        process.ended = true;
        if (running === process && phase === 'ready') {
          phase = 'error';
          reason = 'Lighting Sandbox exited.';
        }
        resolve();
      };
      child.once('close', end);
      child.once('error', error => {
        process.error = error.message;
      });
    });
    running = process;
    const deadline = Date.now() + 12000;
    while (!closed && !process.ended && Date.now() < deadline) {
      const health =
        process.listening &&
        (await transport
          .request('/health')
          .then(async res => {
            const body = JSON.parse(res.body);
            return res.ok && body.service === 'lighting-diagnostics' && body.running && !body.preflight;
          })
          .catch(() => false));
      if (health && !process.ended) {
        lastReadyAt = new Date().toISOString();
        return;
      }
      await sleep(125);
    }
    if (!closed) {
      const stage = process.listening ? 'waiting for healthy workers' : 'waiting for the Python listener';
      throw new Error(
        process.error ||
          (process.ended
            ? 'Lighting Sandbox exited before it was ready.'
            : 'Lighting Sandbox readiness timed out while ' + stage + '.'),
      );
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = true;
      if (!rebuild)
        rebuild = reload().finally(() => {
          rebuild = null;
        });
    }, 250);
  }
  async function reload() {
    while (pending && !closed) {
      pending = false;
      phase = 'rebuilding';
      let failure = 'Lighting Sandbox source validation failed.';
      try {
        const files = [
          entry,
          ...(await readdir(source)).filter(file => file.endsWith('.py')).map(file => join(source, file)),
          ...(await readdir(shared, { recursive: true }))
            .filter(file => file.endsWith('.py'))
            .map(file => join(shared, file)),
        ];
        await exec(
          python,
          [
            '-I',
            '-S',
            '-B',
            '-c',
            'import sys; [compile(open(p, "rb").read(), p, "exec") for p in sys.argv[1:]]',
            ...files,
          ],
          { ...settings, env, timeout: 7000 },
        );
        failure = 'Lighting Sandbox start or exit failed.';
        await stopChild();
        if (closed) return;
        await launch();
        if (!closed) {
          phase = 'ready';
          reason = null;
        }
      } catch (error) {
        reason = failure;
        const detail = error instanceof Error && 'stderr' in error && error.stderr;
        console.error(failure + '\n' + (detail || (error instanceof Error ? error.message : error)));
        try {
          await stopChild();
          phase = 'error';
        } catch (closeError) {
          phase = 'recovery-required';
          reason = closeError instanceof Error ? closeError.message : String(closeError);
          console.error(closeError);
        }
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
    const watched: [folder: string, recursive: boolean][] = [
      [source, false],
      [shared, true],
      [join(workspace, 'scripts/dev'), false],
    ];
    for (const [directory, recursive] of watched) {
      const watcher = watch(directory, { recursive }, (_event, file) => {
        if (file?.endsWith('.py') && (directory !== join(workspace, 'scripts/dev') || file === 'lighting_sandbox.py'))
          schedule();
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

  async function saveSnapshot() {
    if (closed || phase !== 'ready' || saving)
      throw new Error('Lighting Sandbox must be ready and idle to make a snapshot.');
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
        await exec(
          python,
          [
            '-I',
            '-S',
            '-B',
            '-c',
            'import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); from local_home.backup import backup_database; backup_database(Path(sys.argv[2]), Path(sys.argv[3]))',
            join(workspace, 'shared/python/local_home'),
            data,
            candidate,
          ],
          { ...settings, env, timeout: 12000 },
        );
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(candidate)) hash.update(chunk);
        await writeFile(
          metadata,
          JSON.stringify(
            {
              schema: 1,
              component: 'lighting',
              mode: 'sandbox',
              createdAt,
              database: 'lighting.sqlite3',
              sha256: hash.digest('hex'),
            },
            null,
            2,
          ) + '\n',
          { flag: 'wx' },
        );
        await rename(staging, destination);
        return { path: destination };
      } catch (error) {
        for (const file of [metadata, candidate]) await unlink(file).catch(() => {});
        await rmdir(staging).catch(() => {});
        throw error;
      }
    })();
    try {
      return await saving;
    } finally {
      saving = null;
    }
  }

  const { accepts, bootstrap, proxy } = transport;
  return { accepts, bootstrap, close, proxy, snapshot, saveSnapshot };
}
