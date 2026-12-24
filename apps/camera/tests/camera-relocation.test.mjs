import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

// The worker reaches the camera only at the address in `answers`.
const fixture = data => `
  import { registerHooks } from 'node:module';
  registerHooks({ load(url, context, next) {
    if (url.endsWith('/device-inventory.mts')) return { format: 'module', shortCircuit: true, source: \`
      const camera = { did: 'private-identity', model: 'mxiang.camera.moc006', lens: '0', host: '192.168.1.5',
        direct: true, singleSource: true, recordings: true, unprojected: true };
      export const cameraInventory = async () => ({ sources: new Map([['entry', camera]]), executable: true, revision: 'one' });\` };
    if (url.endsWith('/device-tool.mts')) return { format: 'module', shortCircuit: true, source: \`
      import { PassThrough } from 'node:stream'; import { EventEmitter } from 'node:events';
      import { appendFileSync, readFileSync } from 'node:fs'; import { DeviceError } from './device-protocol.mts';
      let refused = 0; const state = () => JSON.parse(readFileSync(${JSON.stringify(join(data, 'network.json')).replaceAll('\\', '\\\\')}, 'utf8'));
      const log = line => appendFileSync(${JSON.stringify(join(data, 'calls.txt')).replaceAll('\\', '\\\\')}, line + '\\\\n');
      export const verifyBuild = async () => ({ verified: true, build: null });
      export const activeWorkers = () => 0, stopWorkers = async () => {};
      export const runTool = async (target, operation) => { log(operation);
        if (operation !== 'locate') throw new DeviceError('cameraUnavailable');
        const { found } = state(); if (!found) throw new DeviceError('addressLookupFailed');
        return Buffer.from(JSON.stringify({ host: found })); };
      export const startTool = async (target, operation, extra, signal) => {
        const host = target.connect || target.host; log(operation + ' ' + host);
        const worker = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null, kill() { end(null); } });
        let settle; const done = new Promise(resolve => { settle = resolve; });
        const end = error => { if (worker.exitCode !== null) return; worker.exitCode = error ? 1 : 0; worker.stdout.end(); settle(error); worker.emit('close'); };
        const { answers, failure = 'transport', full = 0 } = state();
        signal.addEventListener('abort', () => end(null), { once: true });
        worker.stdin.on('finish', () => end(null)); worker.stdin.resume();
        setImmediate(() => { if (refused < full) { refused++; return end(null); } if (answers !== host) return end(new DeviceError(failure));
          const packet = Buffer.alloc(10); packet[0] = 'J'.charCodeAt(0); packet.writeUInt32BE(1, 5); packet[9] = 49; worker.stdout.write(packet); });
        return { worker, done, stop: () => end(null) }; };\` };
    return next(url, context);
  } });`;

test(
  'opening recordings finds a camera that moved to another address, once and without the page asking',
  { timeout: 20000 },
  async t => {
    const data = await mkdtemp(join(tmpdir(), 'homehub-relocation-'));
    t.after(() => rm(data, { recursive: true, force: true }));
    const network = state => writeFile(join(data, 'network.json'), JSON.stringify(state));
    const calls = async () => {
      const text = await readFile(join(data, 'calls.txt'), 'utf8').catch(() => '');
      await rm(join(data, 'calls.txt'), { force: true });
      return text.split('\n').filter(Boolean);
    };
    const hook = join(data, 'fixture.mjs');
    await writeFile(hook, fixture(data));
    // The engine runs and has no stream of its own for this camera.
    const engine = createServer((_, res) => res.end('{}')).listen(0, '127.0.0.1');
    await once(engine, 'listening');
    t.after(() => {
      engine.closeAllConnections();
      engine.close();
    });
    const reserved = createServer().listen(0, '127.0.0.1');
    await once(reserved, 'listening');
    const { port } = reserved.address();
    await new Promise(resolve => reserved.close(resolve));

    async function service(run) {
      const child = spawn(
        process.execPath,
        ['--import', pathToFileURL(hook).href, fileURLToPath(new URL('../server.mjs', import.meta.url))],
        {
          env: {
            ...process.env,
            CAMERA_DATA_DIR: data,
            CAMERA_HUB_PORT: String(port),
            CAMERA_GO2RTC_PORT: String(engine.address().port),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      const exited = once(child, 'exit');
      let errors = '';
      child.stderr.setEncoding('utf8').on('data', text => {
        errors += text;
      });
      try {
        assert.equal(
          await Promise.race([once(child.stdout, 'data').then(() => true), exited.then(() => false)]),
          true,
          errors,
        );
        const origin = 'http://127.0.0.1:' + port;
        const {
          devices: [{ id }],
        } = await (await fetch(origin + '/api/device-capabilities')).json();
        await run(async () => {
          const controller = new AbortController();
          const response = await fetch(
            origin + '/api/devices/' + id + '/session?view=' + randomUUID() + '&mode=archive',
            { signal: controller.signal },
          );
          const error = response.ok ? undefined : (await response.json()).error;
          controller.abort();
          for (let leases = 1; leases;) leases = (await (await fetch(origin + '/health')).json()).device.cameraLeases;
          return { status: response.status, error };
        });
      } finally {
        child.kill();
        await exited;
      }
    }

    await network({ answers: '192.168.1.77', found: '192.168.1.77' });
    await service(async open => {
      assert.deepEqual(await open(), { status: 200, error: undefined });
      assert.deepEqual(await calls(), ['session 192.168.1.5', 'locate', 'session 192.168.1.77']);
      assert.deepEqual(await open(), { status: 200, error: undefined });
      assert.deepEqual(await calls(), ['session 192.168.1.77'], 'the verified address is kept');
      // Moving again within a minute does not repeat the network search.
      await network({ answers: '192.168.1.90', found: '192.168.1.90' });
      assert.deepEqual(await open(), { status: 502, error: 'transport' });
      assert.deepEqual(
        await calls(),
        ['session 192.168.1.77', 'session 192.168.1.77'],
        'one more try, and no second search',
      );
    });
    await service(async open => {
      await network({ answers: null, found: null });
      assert.deepEqual(await open(), { status: 502, error: 'transport' }, 'a camera that is off keeps its own reason');
      assert.deepEqual(await calls(), ['session 192.168.1.77', 'locate', 'session 192.168.1.77']);
    });
    await service(async open => {
      await network({ answers: null, found: '192.168.1.90', failure: 'cameraUnavailable' });
      assert.deepEqual(await open(), { status: 502, error: 'cameraUnavailable' });
      assert.deepEqual(await calls(), ['session 192.168.1.77'], 'only an unanswered address is looked up');
    });
    await service(async open => {
      await network({ answers: null, found: '192.168.1.90', failure: 'addressConflict' });
      assert.deepEqual(
        await open(),
        { status: 502, error: 'addressConflict' },
        'a second device at the address is named',
      );
      assert.deepEqual(
        await calls(),
        ['session 192.168.1.77', 'session 192.168.1.77'],
        'one more try without a search',
      );
    });
    await service(async open => {
      await network({ answers: '192.168.1.77', full: 2 });
      assert.deepEqual(await open(), { status: 200, error: undefined }, 'a place that frees up in time is used');
      assert.deepEqual(await calls(), Array(3).fill('session 192.168.1.77'));
    });
    await service(async open => {
      await network({ answers: '192.168.1.77', full: 9 });
      assert.deepEqual(await open(), { status: 409, error: 'cameraFull' }, 'a camera with all its viewers says so');
      assert.deepEqual(await calls(), Array(3).fill('session 192.168.1.77'));
    });
  },
);
