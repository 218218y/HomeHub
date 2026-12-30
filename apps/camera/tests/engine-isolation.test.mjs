import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeArchiveCatalog, decodeArchiveEvents } from '../public/archive-contracts.js';
import { decodeInventory } from '../public/camera-inventory.js';

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
}

const view = '44557700-18f4-4000-a100-76f20e08daa0';
function directResponse(origin, id, ticket) {
  return new Promise((resolve, reject) => {
    const req = request(
      origin + '/stream?id=' + id + '&engine=xiaomi&view=' + view + (ticket ? '&control=' + ticket : ''),
      {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Origin: origin,
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      },
    );
    req.on('upgrade', (_, socket, head) => {
      const chunks = [head];
      socket.on('data', chunk => chunks.push(chunk));
      socket.on('error', reject);
      socket.on('end', () => {
        socket.destroy();
        resolve(Buffer.concat(chunks).toString());
      });
    });
    req.on('response', response => {
      response.resume();
      reject(new Error('Upgrade failed: ' + response.statusCode));
    });
    req.on('error', reject);
    req.setTimeout(6000, () => req.destroy(new Error('Upgrade timed out')));
    req.end();
  });
}

function openEngineProxy(origin, id) {
  return new Promise((resolve, reject) => {
    const req = request(origin + '/stream?id=' + id, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        Origin: origin,
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.on('upgrade', (_, socket) => resolve(socket));
    req.on('response', response => {
      response.resume();
      reject(new Error('Proxy upgrade failed: ' + response.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test(
  'native catalog and device operations survive a stopped engine and refuse an unverified handoff',
  { timeout: 20000 },
  async t => {
    const data = await mkdtemp(join(tmpdir(), 'homehub-engine-isolation-'));
    t.after(() => rm(data, { recursive: true, force: true }));
    const hook = join(data, 'fixture.mjs');
    await writeFile(
      hook,
      `
    import { registerHooks } from 'node:module';
    const inventory = {
      entry: { did: 'private-identity', model: 'isa.camera.hlc7', lens: '0', host: '192.168.1.5',
        direct: true, singleSource: true, recordings: true, move: true, power: true },
    };
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/device-inventory.mts')) return { format: 'module', shortCircuit: true, source:
        'import { existsSync } from "node:fs"; let read = 0; const sources = new Map(Object.entries(' + JSON.stringify(inventory) + '));' +
        'export const cameraInventory = async ({ cachedOnly } = {}) => existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'account-changed')))} + ') && (cachedOnly || !++read) && !read ? { sources: new Map(), executable: true, issue: "inventoryUnavailable" } : ({ sources, executable: true, revision: existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'reject-catalog')))} + ') ? "reject-catalog-revision" : existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'reject-archive')))} + ') ? "reject-archive-revision" : existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'replaced')))} + ') ? "replaced-revision" : existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'replace')))} + ') ? "replace-revision" : existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'new-revision')))} + ') ? "new-revision" : "fixture-revision" });' +
        'export const configuredCameras = async () => sources;' };
      if (url.endsWith('/device-tool.mts')) return { format: 'module', shortCircuit: true, source:
        'import { DeviceError } from "./device-protocol.mts"; import { existsSync, writeFileSync } from "node:fs";' +
        'export const verifyBuild = async () => ({ verified: true, build: null });' +
        'export const activeWorkers = () => 0, stopWorkers = async () => {};' +
        'export const startTool = async () => { throw new DeviceError(existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'reject-auth')))} + ') ? "profileSignIn" : "cameraUnavailable"); };' +
        'let on = true;' +
        'export const runTool = async (target, operation, extra) => {' +
        'if (operation === "cameraPower") { if (extra.powerLab.on !== undefined) on = extra.powerLab.on; return Buffer.from(JSON.stringify({ on })); }' +
        'if (operation === "cameraSettings") return Buffer.from(JSON.stringify(extra.storage ? { storageResult: "accepted" } : { values: {}, writable: [], observations: { sdStatus: "ready", sdTotalKiB: 128000, sdFreeKiB: 32000, sdFreePercent: 25 }, storageActions: ["format"] }));' +
        'if (operation === "cameraEvents") return Buffer.from(JSON.stringify({ events: [{ atMs: extra.eventWindow.beginMs+1000, kind: "person", ignored: "private", image: { fileId: "cloud-file", storeId: "cloud-store" } }], partial: false }));' +
        'if (operation === "cameraEventImage") { if (extra.eventImage.fileId !== "cloud-file" || extra.eventImage.storeId !== "cloud-store") throw Error("bad image reference"); return Buffer.from([255,216,255,217]); }' +
        'if (operation === "catalog") { if (existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'reject-catalog')))} + ')) throw new DeviceError("deviceAuthentication"); if (existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'reject-archive')))} + ')) throw new DeviceError("archiveCardMissing"); if (existsSync(' + ${JSON.stringify(JSON.stringify(join(data, 'replace')))} + ')) writeFileSync(' + ${JSON.stringify(JSON.stringify(join(data, 'replaced')))} + ', ""); return Buffer.from(JSON.stringify({ clips: [{ start: 1700000000, duration: 60, event: false }], partial: false })); }' +
        'if (operation === "locate") return Buffer.from(JSON.stringify({ host: "not-a-private-address" }));' +
        'if (operation === "xiaomiStatus") return Buffer.from(JSON.stringify({ accounts: 0 }));' +
        'if (operation === "xiaomiDiscovery") return Buffer.from(JSON.stringify({ refreshedAccounts: 1, matchedChannels: 1 }));' +
        'if (operation === "xiaomiLogout") return Buffer.from(JSON.stringify({ removed: true }));' +
        'if (operation === "xiaomiRefresh" && extra.xiaomiAccount === "a".repeat(64)) return Buffer.from(JSON.stringify({ attemptedAccounts: 1 }));' +
        'return startTool(); };' };
      return next(url, context);
    } });
  `,
    );
    let activeProducer = false;
    let malformed = false;
    const engine = createServer((req, res) => {
      if (req.url === '/api') return res.end(JSON.stringify({ version: '1.11.0' }));
      if (malformed) return res.end('bad catalog');
      const producers = activeProducer
        ? [{ id: 42, format_name: 'xiaomi/miss' }]
        : [{ url: 'xiaomi://private-source' }];
      res.end(JSON.stringify({ entry: { consumers: null, producers }, other: { consumers: null, producers: null } }));
    });
    const enginePeers = new Set();
    engine.on('upgrade', (req, peer) => {
      peer.allowHalfOpen = true;
      enginePeers.add(peer);
      peer.on('close', () => enginePeers.delete(peer));
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      peer.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      );
      peer.resume();
    });
    t.after(() => {
      for (const peer of enginePeers) peer.destroy();
    });
    t.after(() => engine.close());
    const enginePort = await listen(engine);
    const reservation = createServer();
    const cameraPort = await listen(reservation);
    const broker = createServer();
    const brokerPort = await listen(broker);
    t.after(() => close(broker));
    await close(reservation);
    const origin = 'http://127.0.0.1:' + cameraPort;
    const env = { ...process.env };
    delete env.CAMERA_LIVE_RECORDING_IDS;
    delete env.CAMERA_ARCHIVE_RECORDING_IDS;
    delete env.CAMERA_GO2RTC_RECORDING_IDS;
    delete env.CAMERA_CATALOG_IDLE_IDS;
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(hook).href, fileURLToPath(new URL('../server.mjs', import.meta.url))],
      {
        env: {
          ...env,
          CAMERA_DATA_DIR: data,
          CAMERA_HUB_PORT: String(cameraPort),
          CAMERA_GO2RTC_PORT: String(enginePort),
          CAMERA_ARCHIVE_BROKER_PORT: String(brokerPort),
          CAMERA_LIVE_RECORDING_DIRECTORY: join(data, 'recordings'),
          CAMERA_LIVE_RECORDING_MAX_MIB: '16',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const exited = once(child, 'exit');
    t.after(async () => {
      child.kill();
      await exited;
    });
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      errors += chunk;
    });
    const ready = await Promise.race([once(child.stdout, 'data').then(() => true), exited.then(() => false)]);
    assert.equal(ready, true, errors);
    const json = async path => {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const online = await json('/api/cameras');
    assert.deepEqual(decodeInventory(online), online);
    const runtime = await fetch(origin + '/assets/runtime.js');
    assert.equal(runtime.status, 200);
    const brokerOrigin = 'http://127.0.0.1:' + brokerPort;
    assert.ok((await runtime.text()).includes('mount ? null : ' + JSON.stringify({ origin, broker: brokerOrigin })));
    const connectSrc = runtime.headers
      .get('content-security-policy')
      .split('; ')
      .find(directive => directive.startsWith('connect-src '));
    assert.equal(connectSrc, "connect-src 'self' ws://127.0.0.1:" + cameraPort + ' ' + brokerOrigin);
    assert.equal(online.go2rtcAvailable, true);
    assert.equal(online.cameras.length, 2);
    const [native] = online.cameras;
    assert.equal(native.features.direct, true);
    assert.equal(native.features.liveRecording, true);
    assert.equal(native.features.archiveRecording, true);
    assert.equal(native.features.catalogWarmup, true);
    assert.equal(native.features.go2rtcRecording, undefined);
    assert.equal(online.cameras[1].features?.liveRecording, undefined);
    assert.equal(online.cameras[1].features?.archiveRecording, undefined);
    assert.doesNotMatch(JSON.stringify(online), /192\.168|private-identity|private-source/);
    assert.match(await directResponse(origin, native.id), /cameraUnavailable/);
    assert.deepEqual(await json('/api/xiaomi-account'), { accounts: 0 });
    const preview = origin + '/api/xiaomi-account/preview';
    const headers = { Origin: origin, 'X-Camera-Action': 'xiaomi-account' };
    assert.equal((await fetch(preview, { method: 'POST' })).status, 403);
    assert.equal((await fetch(preview, { method: 'POST', headers, body: 'unexpected' })).status, 400);
    assert.deepEqual(await (await fetch(preview, { method: 'POST', headers })).json(), {
      refreshedAccounts: 1,
      matchedChannels: 1,
    });
    assert.equal((await fetch(preview, { method: 'POST', headers })).status, 429);
    const forget = origin + '/api/xiaomi-account/saved/' + 'a'.repeat(64);
    assert.equal((await fetch(forget + '/refresh', { method: 'POST' })).status, 403);
    assert.equal((await fetch(forget + '/refresh', { method: 'DELETE', headers })).status, 405);
    assert.deepEqual(await (await fetch(forget + '/refresh', { method: 'POST', headers })).json(), {
      attemptedAccounts: 1,
    });
    assert.equal((await fetch(forget + '/refresh', { method: 'POST', headers })).status, 429);
    assert.equal((await fetch(forget, { method: 'DELETE' })).status, 403);
    assert.equal((await fetch(forget, { method: 'POST', headers })).status, 405);
    assert.deepEqual(await (await fetch(forget, { method: 'DELETE', headers })).json(), { removed: true });

    const control = origin + '/api/devices/' + native.id + '/control';
    const tab = '2519d390-18f4-4000-a100-beef0e08daac';
    const reserve = (body, originHeader = origin) =>
      fetch(control, {
        method: 'POST',
        headers: { Origin: originHeader, 'X-Camera-Action': 'control', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await reserve({ tab, owner: view }, 'https://foreign.invalid')).status, 403);
    const { ticket } = await (await reserve({ tab, owner: view })).json();
    assert.match(ticket, /^[a-f0-9]{48}$/);
    assert.deepEqual(await (await reserve({ tab, owner: view })).json(), { ticket });
    assert.equal((await reserve({ tab: view, owner: tab })).status, 409);
    assert.match(await directResponse(origin, native.id), /cameraInUse/);
    assert.match(await directResponse(origin, native.id, ticket), /cameraUnavailable/);
    assert.match(await directResponse(origin, native.id, ticket), /cameraInUse/);
    for (let cycle = 0; cycle < 50; cycle++) {
      const proposed = await reserve({ tab, owner: view });
      assert.equal(proposed.status, 200);
      const { ticket: current } = await proposed.json();
      assert.notEqual(current, ticket);
      if (cycle % 2) {
        assert.equal((await reserve({ tab, owner: view, release: current })).status, 200);
        assert.match(await directResponse(origin, native.id, current), /cameraInUse/);
      } else {
        assert.match(await directResponse(origin, native.id, current), /cameraUnavailable/);
      }
    }
    assert.equal((await json('/health')).device.controlReservations, 0);

    const proxy = await openEngineProxy(origin, native.id);
    t.after(() => proxy.destroy());
    assert.equal((await json('/health')).device.liveClients, 1);
    const cached = origin + '/api/devices/' + native.id + '/archive?cacheOnly=1';
    const powerPath = origin + '/api/devices/' + native.id + '/power';
    const power = (on, expected) =>
      fetch(powerPath, {
        method: 'POST',
        headers: { Origin: origin, 'X-Camera-Action': 'power', 'Content-Type': 'application/json' },
        body: JSON.stringify({ on, expected }),
      });
    assert.equal((await fetch(powerPath, { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await power(false, true)).status, 409, 'Power must not cut an active go2rtc stream');
    const warm = () =>
      fetch(origin + '/api/devices/' + native.id + '/catalog-warmup', {
        method: 'POST',
        headers: { Origin: origin, 'X-Camera-Action': 'catalog-warmup' },
      }).then(async response => {
        assert.equal(response.status, 200);
        return response.json();
      });
    const cachedResponse = await fetch(cached);
    assert.equal(cachedResponse.status, 200);
    assert.equal(cachedResponse.headers.get('cache-control'), 'no-store');
    const cacheMiss = await cachedResponse.json();
    assert.equal(decodeArchiveCatalog(cacheMiss).catalogStatus, 'miss');
    assert.deepEqual(decodeArchiveCatalog(cacheMiss), cacheMiss);
    assert.equal((await fetch(cached + '&refresh=1')).status, 400);
    assert.equal((await fetch(cached, { headers: { Origin: 'https://foreign.invalid' } })).status, 403);
    const beside = await warm();
    assert.deepEqual(
      [beside.status, beside.lastRefresh],
      ['refreshed', 'complete'],
      'the list is read beside a picture',
    );
    const asked = await fetch(origin + '/api/devices/' + native.id + '/archive?refresh=1');
    assert.equal(asked.status, 200);
    assert.equal(decodeArchiveCatalog(await asked.json()).catalogStatus, 'complete');
    assert.equal((await json('/health')).device.liveClients, 1);
    assert.equal((await json('/health')).device.archiveRequests, 0);
    assert.equal((await json('/health')).device.cameraLeases, 0);
    proxy.end();
    for (let attempt = 0; attempt < 30 && (await json('/health')).device.liveClients; attempt++) await delay(15);
    assert.equal(
      (await json('/health')).device.liveClients,
      0,
      'a TCP FIN must release go2rtc even if its upstream socket stays open',
    );
    // The page that formats closes its picture just before: the request waits for the camera to become free.
    const cardPath = origin + '/api/devices/' + native.id + '/settings';
    const { storageTicket } = await (await fetch(cardPath)).json();
    let formatted = false;
    activeProducer = true;
    const formatting = fetch(cardPath, {
      method: 'POST',
      headers: { Origin: origin, 'X-Camera-Action': 'settings', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'format', ticket: storageTicket, confirmation: 'פרמוט' }),
    }).finally(() => {
      formatted = true;
    });
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(formatted, false, 'the card is not formatted under an open picture');
    activeProducer = false;
    assert.deepEqual(await (await formatting).json(), { storageResult: 'accepted' });
    const refreshed = await warm();
    assert.equal(refreshed.status, 'refreshed');
    assert.equal(refreshed.lastRefresh, 'complete');
    const fresh = await warm();
    assert.equal(fresh.status, 'fresh');
    assert.equal(fresh.checkedAt, refreshed.checkedAt);
    assert.ok(fresh.retryInMs > 290000 && fresh.retryInMs <= 300000);
    const eventPath = '/api/devices/' + native.id + '/events?begin=1700000000000&end=1700000300000';
    const [events, concurrent] = await Promise.all([json(eventPath), json(eventPath)]);
    assert.deepEqual(decodeArchiveEvents(events, 1700000000000, 1700000300000), events);
    const { checkedAt, ...details } = events;
    assert.ok(Number.isSafeInteger(checkedAt));
    assert.deepEqual(events, concurrent);
    const imageRef = details.events[0].imageRef;
    assert.match(imageRef, /^[a-f0-9]{64}$/);
    assert.deepEqual(details, {
      scope: 'lens',
      partial: false,
      events: [{ atMs: 1700000001000, kind: 'person', imageRef }],
    });
    const imagePath = '/api/devices/' + native.id + '/event-image?ref=';
    const image = await fetch(origin + imagePath + imageRef);
    assert.equal(image.status, 200);
    assert.match(image.headers.get('content-type'), /^image\/jpeg/);
    assert.equal(image.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([255, 216, 255, 217]));
    assert.equal((await fetch(origin + imagePath + '0'.repeat(64))).status, 410);
    assert.equal((await fetch(origin + imagePath + imageRef + '&fileId=cloud-file')).status, 400);
    assert.equal((await (await power(false, true)).json()).on, false);
    assert.match(await directResponse(origin, native.id), /cameraOff/);
    assert.equal((await (await power(true, false)).json()).on, true);
    const reverse = await openEngineProxy(origin, native.id);
    t.after(() => reverse.destroy());
    assert.equal((await json('/health')).device.liveClients, 1);
    [...enginePeers].at(-1).end();
    for (let attempt = 0; attempt < 30 && (await json('/health')).device.liveClients; attempt++) await delay(15);
    assert.equal(
      (await json('/health')).device.liveClients,
      0,
      'an upstream TCP FIN must release go2rtc even if its client stays open',
    );
    for (const peer of enginePeers) peer.destroy();

    activeProducer = true;
    assert.match(await directResponse(origin, native.id), /cameraInUse/);
    activeProducer = false;
    malformed = true;
    assert.match(await directResponse(origin, native.id), /engineUnavailable/);
    await close(engine);

    const offline = await json('/api/cameras');
    assert.deepEqual(decodeInventory(offline), offline);
    assert.equal(offline.go2rtcAvailable, false);
    assert.deepEqual(
      offline.cameras.map(camera => camera.id),
      online.cameras.map(camera => camera.id),
    );
    assert.equal(offline.cameras[0].go2rtcAvailable, false);
    const health = await json('/health');
    assert.equal(health.ready, true);
    assert.equal(health.status, 'degraded');
    assert.deepEqual((await json('/api/device-capabilities')).devices, [{ ...native.features, poweredOff: false }]);
    await writeFile(join(data, 'reject-auth'), '');
    assert.match(await directResponse(origin, native.id), /profileSignIn/);
    assert.match(await directResponse(origin, native.id), /profileSignIn/, 'explicit live retry remains permitted');
    const authHealth = await json('/health');
    assert.deepEqual(authHealth.device.recentErrors.at(-1), {
      code: 'profileSignIn',
      at: authHealth.device.recentErrors.at(-1).at,
      operation: 'live',
      camera: native.id,
      model: 'isa.camera.hlc7',
      lens: '0',
    });

    malformed = false;
    await listen(engine, enginePort);
    online.cameras[0].features.poweredOff = false;
    assert.deepEqual(await json('/api/cameras'), online);
    await writeFile(join(data, 'new-revision'), '');
    const suppressed = await warm();
    assert.equal(suppressed.status, 'deferred');
    assert.equal(suppressed.checkedAt, null);
    assert.ok(
      suppressed.retryInMs > 100000 && suppressed.retryInMs <= 120000,
      'an auth rejection must suppress a fresh background open',
    );
    const manual = await fetch(origin + '/api/devices/' + native.id + '/archive?date=2023-11-14');
    assert.equal(manual.status, 200, 'a foreground catalogue request must still be allowed');
    const catalog = await manual.json();
    assert.deepEqual(decodeArchiveCatalog(catalog, { date: '2023-11-14' }), catalog);
    assert.equal((await warm()).status, 'fresh');

    const locate = () =>
      fetch(origin + '/api/devices/' + native.id + '/locate', {
        method: 'POST',
        headers: { Origin: origin, 'X-Camera-Action': 'locate' },
      });
    const badAddress = await locate();
    assert.equal(badAddress.status, 502);
    assert.equal((await badAddress.json()).error, 'addressLookupFailed');
    const throttled = await locate();
    assert.equal(throttled.status, 200);
    const skipped = await throttled.json();
    assert.equal(skipped.status, 'deferred');
    assert.equal(skipped.addressChanged, false);
    assert.ok(skipped.retryInMs > 0 && skipped.retryInMs <= 60000);

    // The account changed: once before the read, when the list of cameras is not known yet, and once during it.
    await writeFile(join(data, 'account-changed'), '');
    const unknown = await warm();
    assert.deepEqual([unknown.status, unknown.failure], ['deferred', undefined]);
    assert.ok(unknown.retryInMs > 0 && unknown.retryInMs <= 15000);
    assert.equal((await warm()).status, 'fresh', 'the first answer had the list read again');
    await writeFile(join(data, 'replace'), '');
    const replaced = await warm();
    assert.deepEqual([replaced.status, replaced.failure], ['deferred', undefined]);

    // The camera answered and its card did not: a result for this lens, which holds back no other connection.
    await writeFile(join(data, 'reject-archive'), '');
    const noCard = await warm();
    assert.equal(noCard.status, 'deferred');
    assert.equal(noCard.reason, undefined);
    assert.equal(noCard.failure, 'archiveCardMissing');
    assert.equal(noCard.lastRefresh, 'failed');
    assert.ok(noCard.retryInMs > 10000);
    const cardError = (await json('/health')).device.recentErrors.at(-1);
    assert.deepEqual([cardError.code, cardError.operation], ['archiveCardMissing', 'catalog-warmup']);
    const again = await warm();
    assert.deepEqual([again.status, again.reason, again.failure], ['deferred', undefined, undefined]);

    await writeFile(join(data, 'reject-catalog'), '');
    const failedWarm = await warm();
    assert.equal(failedWarm.status, 'deferred');
    assert.equal(failedWarm.reason, 'connectionCooldown');
    assert.equal(failedWarm.failure, 'deviceAuthentication');
    assert.equal(failedWarm.lastRefresh, 'failed');
    assert.ok(failedWarm.retryInMs > 100000);
    const recorded = (await json('/health')).device.recentErrors;
    assert.equal(recorded.at(-1).code, 'deviceAuthentication');
    assert.equal(recorded.at(-1).operation, 'catalog-warmup');
    const nextWarm = await warm();
    assert.equal(nextWarm.status, 'deferred');
    assert.equal(nextWarm.reason, 'connectionCooldown');
    assert.equal(nextWarm.failure, undefined, 'a cooldown must not open another worker');
    assert.deepEqual((await json('/health')).device.recentErrors, recorded);
  },
);
