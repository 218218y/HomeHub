import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyCameraAddress } from '../apps/camera/camera-addresses.mjs';
import { go2rtcFragments, recordingFragment, recordingInit } from '../apps/camera/live-recording-mp4.mts';

const registry = JSON.parse(await readFile(new URL('../config/apps.json', import.meta.url), 'utf8'));
const loopback = '127.0.0.1';

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

async function eventually(read, accept, signal) {
  for (;;) {
    signal.throwIfAborted();
    const value = await read();
    if (accept(value)) return value;
    await delay(50, undefined, { signal });
  }
}

function processFixture(t, command, args, options) {
  const child = spawn(command, args, { ...options, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-4096);
  });
  let failure;
  child.on('error', error => {
    failure = error;
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    child.kill();
    await exited;
  });
  return () => {
    if (failure || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(failure?.message ?? command + ' exited: ' + stderr);
    }
  };
}

async function readJson(url, checkProcess) {
  checkProcess();
  const response = await fetch(url, { signal: AbortSignal.timeout(1500) }).catch(() => null);
  return response?.ok ? response.json() : undefined;
}

function receiveMedia(url, origin, signal) {
  const socket = new WebSocket(url, { headers: { Origin: origin } });
  socket.binaryType = 'arraybuffer';
  let mime;
  let init;
  const samples = new Set();
  const media = new Promise((resolve, reject) => {
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'mse', value: 'avc1.640029,mp4a.40.2' })));
    socket.addEventListener('message', event => {
      try {
        if (typeof event.data === 'string') {
          const message = JSON.parse(event.data);
          assert.equal(message.type, 'mse', message.value);
          assert.equal(mime, undefined);
          mime = message.value;
          assert.match(mime, /^video\/mp4; codecs="avc1\.[a-f0-9]{6},mp4a\.40\.2"$/i);
          return;
        }
        const bytes = Buffer.from(event.data);
        assert.ok(mime, 'go2rtc announces the format before binary data');
        if (!init) {
          init = recordingInit(bytes);
          assert.equal(init.video.codec, 'avc1');
          assert.equal(init.audio?.codec, 'mp4a');
          return;
        }
        for (const fragment of go2rtcFragments(bytes)) {
          const packet = recordingFragment(fragment);
          if (packet.keyframe(init.video)) samples.add(init.video.id);
          if (packet.id === init.audio?.id) samples.add(packet.id);
        }
        if (samples.size === 2) resolve();
      } catch (error) {
        reject(error);
      }
    });
    socket.addEventListener('error', event => reject(event.error ?? new Error(event.message)));
    socket.addEventListener('close', () => reject(new Error('WebSocket closed before both tracks produced media')));
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return media.finally(() => socket.close());
}

test(
  'pinned go2rtc serves recording-compatible MSE with native AAC and accepts verified address projection',
  { timeout: 35000 },
  async t => {
    assert.ok(process.env.HOMEHUB_TEST_GO2RTC, 'Set HOMEHUB_TEST_GO2RTC to the verified go2rtc executable');
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(28000)]);
    const workspace = await mkdtemp(join(process.env.RUNNER_TEMP || process.cwd(), 'go2rtc-fixture-'));
    const config = join(workspace, 'go2rtc.yaml');
    // Remuxed from archive-blue.mp4 with -bsf:v h264_mp4toannexb,filter_units=remove_types=6.
    const clip = await readFile(new URL('./fixtures/go2rtc-video.h264', import.meta.url));
    const source = {
      did: 'test-device',
      model: 'mxiang.camera.c500os',
      lens: '1',
      host: '192.168.1.12',
      singleSource: true,
      engineSource:
        'xiaomi://test-account:sg@192.168.1.12?did=test-device&model=mxiang.camera.c500os&channel=2&subtype=sd',
    };
    const audio = Buffer.from(Array.from({ length: 1024 }, (_, index) => (index % 20 < 10 ? 0x9f : 0x1f)));
    const mediaSource = createServer((req, res) => {
      if (req.url === '/video.h264') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(clip);
        const timer = setInterval(() => res.write(clip), 250);
        res.once('close', () => clearInterval(timer));
      } else if (req.url === '/audio') {
        res.writeHead(200, { 'Content-Type': 'audio/basic' });
        res.write(audio);
        const timer = setInterval(() => res.write(audio), 125);
        res.once('close', () => clearInterval(timer));
      } else res.writeHead(404).end();
    });
    t.after(() => {
      mediaSource.closeAllConnections();
      mediaSource.close();
    });
    const mediaPort = await listen(mediaSource);
    const engineReservation = createServer();
    const cameraReservation = createServer();
    const [enginePort, cameraPort] = await Promise.all([listen(engineReservation), listen(cameraReservation)]);
    await Promise.all(
      [engineReservation, cameraReservation].map(server => new Promise(resolve => server.close(resolve))),
    );
    const engineOrigin = 'http://' + loopback + ':' + enginePort;
    const cameraOrigin = 'http://' + loopback + ':' + cameraPort;
    await writeFile(
      config,
      JSON.stringify({
        api: { listen: loopback + ':' + enginePort },
        rtsp: { listen: '' },
        webrtc: { listen: '' },
        ffmpeg: { bin: join(workspace, 'missing-ffmpeg.exe') },
        streams: {
          fixture: [
            'http://' + loopback + ':' + mediaPort + '/video.h264',
            'http://' + loopback + ':' + mediaPort + '/audio',
          ],
          xiaomiProjection: source.engineSource,
        },
      }),
    );
    try {
      const engineAlive = processFixture(t, process.env.HOMEHUB_TEST_GO2RTC, ['-c', config], { cwd: workspace });
      const api = await eventually(
        () => readJson(engineOrigin + '/api', engineAlive),
        result => result?.version,
        signal,
      );
      assert.equal(api.version.replace(/^v/, ''), registry.go2rtc.version);

      const camera = fileURLToPath(new URL('../apps/camera/server.mjs', import.meta.url));
      const hook = join(workspace, 'inventory-fixture.mjs');
      const nativeFixture = JSON.stringify(
        'export const cameraInventory = async () => ({ sources: new Map(' +
          JSON.stringify([['xiaomiProjection', source]]) +
          '), executable: true, revision: "fixture" });',
      );
      await writeFile(
        hook,
        'import { registerHooks } from "node:module";\n' +
          'registerHooks({ load(url, context, next) { return url.endsWith("/device-inventory.mjs") ? ' +
          '{ format: "module", shortCircuit: true, source: ' +
          nativeFixture +
          ' } : next(url, context); } });\n',
      );
      const cameraAlive = processFixture(t, process.execPath, ['--import', pathToFileURL(hook).href, camera], {
        env: {
          ...process.env,
          CAMERA_DATA_DIR: workspace,
          CAMERA_HUB_PORT: String(cameraPort),
          CAMERA_GO2RTC_PORT: String(enginePort),
        },
      });
      const inventory = await eventually(
        () => readJson(cameraOrigin + '/api/cameras', cameraAlive),
        result => result?.go2rtcAvailable && result.cameras.length === 2,
        signal,
      );
      const entry = inventory.cameras.find(row => row.name === 'fixture');
      assert.equal(entry.go2rtcAvailable, true);
      const player = await fetch(cameraOrigin + '/engine/video-rtc.js', { signal });
      assert.equal(player.status, 200);
      assert.match(await player.text(), /export.*VideoRTC/);
      await receiveMedia('ws://' + loopback + ':' + cameraPort + '/stream?id=' + entry.id, cameraOrigin, signal);
      await eventually(
        () => readJson(engineOrigin + '/api/streams', engineAlive),
        streams => streams?.fixture && !streams.fixture.consumers?.length,
        signal,
      );

      const projection = inventory.cameras.find(row => row.name === 'xiaomiProjection');
      const repaired = await fetch(cameraOrigin + '/api/devices/' + projection.id + '/locate?repair=engine', {
        method: 'POST',
        headers: { Origin: cameraOrigin, 'X-Camera-Action': 'locate' },
        signal,
      });
      assert.equal(repaired.status, 200);
      assert.deepEqual(await repaired.json(), { changed: true, addressChanged: false });
      const read = () => readJson(engineOrigin + '/api/streams', engineAlive);
      const state = await read();
      assert.equal(new URL(state.xiaomiProjection.producers[0].url).username, '***');
      const update = async (name, url) => {
        assert.equal(new URL(url).username, 'test-account');
        assert.equal(new URL(url).password, 'sg');
        const query = new URLSearchParams({ name, src: url });
        const response = await fetch(engineOrigin + '/api/streams?' + query, { method: 'PATCH', signal });
        assert.equal(response.status, 200);
        await response.body?.cancel();
      };
      const configured = new Map([['xiaomiProjection', source]]);
      assert.equal(
        await applyCameraAddress(configured, state, source, '192.168.1.14', source.host, update, read),
        true,
      );
      assert.equal(new URL((await read()).xiaomiProjection.producers[0].url).hostname, '192.168.1.14');
    } finally {
      t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
    }
  },
);
