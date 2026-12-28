import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gatewayAccess } from '../platform/gateway-access.mts';
import { gatewayWebUi } from '../platform/gateway-web-ui.mts';
import { listenGateway } from '../platform/gateway.mts';
import { signWebUi, webUiAssets } from '../platform/web-ui-release.mts';
import { publishGatewayWebUi } from '../scripts/publish-web-ui.mts';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

test(
  'installed HTTPS gateway activates authenticated, compatible signed dashboards and recovers without replay',
  { timeout: 60000 },
  async t => {
    let gateway, controller, access;
    const directory = await testWorkspace(t, 'signed-gateway', async () => {
      access?.shutdown();
      gateway?.closeAllConnections();
      gateway?.close();
      await controller?.close();
    });
    const ca = await testCertificate(directory);
    const bundle = join(directory, 'bundle');
    await promisify(execFile)(process.execPath, ['hub/build-gateway.mts', bundle], { windowsHide: true });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pem = join(directory, 'trusted public.pem');
    await writeFile(pem, publicKey.export({ type: 'spki', format: 'pem' }));
    async function publish(sequence, min = 1) {
      const dir = join(directory, 'publish-' + sequence);
      await appendFile(join(bundle, 'gateway-style.css'), '\n/* signed sequence ' + sequence + ' */\n');
      const options = { source: 'a'.repeat(40), sequence, connectorApi: { min, max: min }, privateKey };
      const id = await publishGatewayWebUi(bundle, dir, options);
      return { id, dir, release: join(dir, 'releases', id), options };
    }
    const first = await publish(1);
    const second = await publish(2);
    const incompatible = await publish(3, 2);
    const fourth = await publish(4);
    const fifth = await publish(5);
    const preview = await signWebUi(bundle, { ...fifth.options, channel: 'preview' });
    const feed = 'https://feed.example.test/homehub/';
    const visited = [];
    let offered = second,
      replacement,
      missing;
    const request = async (input, options) => {
      assert.equal(input.origin, 'https://feed.example.test');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      const path = input.pathname.slice('/homehub/'.length);
      assert.ok(!path.includes('..'));
      visited.push(path);
      if (missing && path.endsWith(missing)) return new Response(null, { status: 404 });
      const bytes = replacement?.get(path) ?? (await readFile(join(offered.dir, path)));
      return new Response(bytes);
    };
    controller = gatewayWebUi(directory, { request });
    access = await gatewayAccess(directory);
    const viewer = await access.update('set', 'viewer', 'view', 'camera');
    const settings = {
      address: '127.0.0.1',
      hostname: 'localhost',
      port: 0,
      origin: '',
      homeOrigin: 'http://127.0.0.1:38732',
      accepts: address => address === '127.0.0.1',
    };
    const resources = { target: () => null, status: () => [], webUi: controller };
    gateway = await listenGateway(settings, directory, access, resources);
    settings.origin = 'https://localhost:' + gateway.address().port;

    const send = (path, { method = 'GET', headers, body } = {}) =>
      new Promise((resolve, reject) => {
        const req = httpsRequest(
          settings.origin + path,
          {
            ca,
            family: 4,
            agent: false,
            method,
            headers: {
              ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
              ...headers,
            },
          },
          res => {
            const chunks = [];
            res.on('data', part => chunks.push(part));
            res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const page = async () => (await send('/')).bytes.toString();
    const base = release => '/ui/' + release.id + '/';
    assert.doesNotMatch(await page(), /homehub-dashboard/);
    assert.equal((await send('/api/v1/status')).code, 401);
    assert.equal((await controller.command(['configure', feed, pem, '1'])).enabled, true);
    assert.equal((await controller.command(['import', first.release])).current.sequence, 1);
    const initial = await page();
    assert.ok(initial.includes('name="homehub-dashboard" content="' + base(first) + '"'));
    assert.ok(initial.includes(base(first) + 'gateway-presentation.css'));
    assert.ok(initial.includes('href="' + base(first) + 'heebo-hebrew.woff2"'));
    assert.ok(initial.includes('src="/portal.js"'));
    assert.match((await send('/portal.js')).bytes.toString(), /dashboardBase \+ 'gateway-home\.js'/);
    assert.match((await send(base(first) + 'gateway-style.css')).bytes.toString(), /signed sequence 1/);
    assert.equal((await send(base(first) + 'gateway-home.js')).code, 401);
    const login = await send('/session', {
      method: 'POST',
      headers: { Origin: settings.origin, 'X-HomeHub-LAN': 'portal' },
      body: JSON.stringify({ name: 'viewer', key: viewer.accessKey }),
    });
    assert.equal(login.code, 200);
    const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
    assert.deepEqual(JSON.parse((await send('/api/v1/status', { headers })).bytes), {
      apiVersion: 1,
      role: 'view',
      manage: false,
      remoteDesktop: false,
      apps: [],
    });
    assert.deepEqual(
      (await send(base(first) + 'gateway-home.js', { headers })).bytes,
      await readFile(join(first.release, 'gateway-home.js')),
    );
    const head = await send(base(first) + 'gateway-icons.svg', { method: 'HEAD' });
    assert.equal(head.code, 200);
    assert.equal(head.bytes.length, 0);
    assert.equal(
      Number(head.headers['content-length']),
      (await readFile(join(first.release, 'gateway-icons.svg'))).length,
    );
    assert.equal(
      (await send(base(first) + 'gateway-home.js', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).code,
      403,
    );
    for (const name of ['web-ui.sig', 'portal.js', 'gateway-style.css?v=1']) {
      assert.equal((await send(base(first) + name, { headers })).code, 404);
    }

    missing = 'gateway-icons.svg';
    await assert.rejects(controller.command(['refresh']), /unavailable/);
    assert.equal(await page(), initial);
    assert.equal((await controller.command(['status'])).issue, 'refreshFailed');
    missing = undefined;
    assert.equal((await controller.command(['refresh'])).current.sequence, 2);
    assert.ok((await page()).includes(base(second)));
    assert.match((await send(base(first) + 'gateway-style.css')).bytes.toString(), /signed sequence 1/);
    assert.match((await send(base(second) + 'gateway-style.css')).bytes.toString(), /signed sequence 2/);

    offered = incompatible;
    visited.length = 0;
    await assert.rejects(controller.command(['refresh']), /Incompatible/);
    assert.deepEqual(visited.sort(), ['web-ui.json', 'web-ui.sig']);
    replacement = preview;
    await assert.rejects(controller.command(['refresh']), /signature/);
    offered = fourth;
    const badCss = Buffer.from(await readFile(join(fourth.release, 'gateway-style.css')));
    badCss[0] ^= 1;
    replacement = new Map([['releases/' + fourth.id + '/gateway-style.css', badCss]]);
    await assert.rejects(controller.command(['refresh']), /integrity/);
    assert.ok((await page()).includes(base(second)));

    await controller.close();
    controller = gatewayWebUi(directory, { request });
    resources.webUi = controller;
    assert.ok((await page()).includes(base(second)));
    await appendFile(join(directory, 'web-ui-gateway', 'releases', second.id, 'gateway-style.css'), 'corrupt');
    assert.ok((await page()).includes(base(first)));
    replacement = undefined;
    offered = second;
    assert.equal((await controller.command(['refresh'])).current.sequence, 2);
    await appendFile(join(directory, 'web-ui-gateway', 'releases', second.id, 'gateway-style.css'), 'corrupt again');
    assert.equal((await controller.command(['rollback'])).current.sequence, 1);
    await assert.rejects(controller.command(['refresh']), /replay/);
    assert.equal((await controller.command(['factory'])).highest, 2);
    assert.doesNotMatch(await page(), /homehub-dashboard/);
    await assert.rejects(controller.command(['import', first.release]), /replay/);
    assert.equal((await controller.command(['import', fourth.release])).current.sequence, 4);
    assert.ok((await page()).includes(base(fourth)));
    await controller.command(['disable']);
    assert.equal((await send(base(fourth) + 'gateway-home.js', { headers })).code, 404);
    assert.doesNotMatch(await page(), /homehub-dashboard/);

    const untrusted = join(directory, 'replacement public.pem');
    await writeFile(untrusted, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }));
    offered = fifth;
    await controller.command(['configure', feed, untrusted, '1', '5']);
    await assert.rejects(controller.command(['refresh']), /signature/);
    assert.doesNotMatch(await page(), /homehub-dashboard/);
    await controller.command(['configure', feed, pem, '5', '5']);
    assert.doesNotMatch(await page(), /homehub-dashboard/);
    controller.tick(1);
    assert.equal((await controller.command(['status'])).current.sequence, 5);
    assert.ok((await page()).includes(base(fifth)));

    await writeFile(join(directory, 'web-ui-gateway', 'selection.json'), '{');
    assert.equal((await controller.command(['status'])).issue, 'cacheUnavailable');
    assert.doesNotMatch(await page(), /homehub-dashboard/);
    await assert.rejects(controller.command(['import', fifth.release]));
  },
);

// Signed synthetic bundles exercise the installed controller independently of Vite.
test('gateway retains a bounded signed release window across restart and withdraws retired versions', async t => {
  let controller;
  const directory = await testWorkspace(t, 'gateway-retention', () => controller?.close());
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pem = join(directory, 'trusted.pem');
  await writeFile(pem, publicKey.export({ type: 'spki', format: 'pem' }));
  const bundle = join(directory, 'bundle');
  await mkdir(bundle);
  const published = [];
  for (let sequence = 1; sequence <= 7; sequence++) {
    for (const name of webUiAssets) await writeFile(join(bundle, name), `${name} sequence ${sequence}`);
    const dir = join(directory, 'published-' + sequence);
    const id = await publishGatewayWebUi(bundle, dir, {
      source: 'b'.repeat(40),
      sequence,
      connectorApi: { min: 1, max: 1 },
      privateKey,
    });
    published.push({ id, path: join(dir, 'releases', id) });
  }
  controller = gatewayWebUi(directory);
  await controller.command(['configure', 'local', pem, '1']);
  for (const release of published.slice(0, 6)) {
    await controller.command(['import', release.path]);
    assert.equal(await controller.selection(), release.id);
  }
  await controller.close();
  controller = gatewayWebUi(directory);
  for (const [index, release] of published.slice(0, 6).entries()) {
    assert.equal(
      (await controller.asset(release.id, 'gateway-home.js'))?.toString(),
      `gateway-home.js sequence ${index + 1}`,
    );
  }
  await controller.command(['import', published[6].path]);
  assert.equal(await controller.asset(published[0].id, 'gateway-home.js'), undefined);
  assert.equal((await controller.asset(published[1].id, 'gateway-home.js'))?.toString(), 'gateway-home.js sequence 2');
  const cache = join(directory, 'web-ui-gateway');
  assert.equal((await readdir(join(cache, 'releases'))).length, 6);
  const replies = await Promise.all(webUiAssets.map(name => controller.asset(published[1].id, name)));
  assert.deepEqual(
    replies.map(bytes => bytes?.toString()),
    webUiAssets.map(name => `${name} sequence 2`),
  );
  await controller.command(['disable']);
  assert.equal(await controller.asset(published[1].id, 'gateway-home.js'), undefined);
  const replacement = join(directory, 'replacement.pem');
  await writeFile(replacement, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }));
  await controller.command(['configure', 'local', replacement, '1']);
  assert.equal(await controller.asset(published[1].id, 'gateway-home.js'), undefined);
  assert.equal(await controller.selection(), undefined);
  await controller.command(['configure', 'local', pem, '7']);
  assert.equal(await controller.asset(published[1].id, 'gateway-home.js'), undefined);
  await controller.command(['configure', 'local', pem, '1']);
  assert.equal((await controller.asset(published[1].id, 'gateway-home.js'))?.toString(), 'gateway-home.js sequence 2');
  // No verified-in-memory bypass when a retained file is corrupted.
  await appendFile(join(cache, 'releases', published[1].id, 'gateway-style.css'), 'corrupt');
  assert.equal(await controller.asset(published[1].id, 'gateway-home.js'), undefined);
  assert.equal((await controller.command(['rollback'])).highest, 7);
  assert.equal(await controller.asset(published[6].id, 'gateway-home.js'), undefined);
  assert.equal(await controller.selection(), published[5].id);
  await controller.command(['factory']);
  assert.equal(await controller.selection(), undefined);
  assert.equal(await controller.asset(published[5].id, 'gateway-home.js'), undefined);
  assert.equal((await readdir(join(cache, 'releases'))).length, 0);
});

test('gateway does not reset the signed release high-water mark after selection loss or stale restore', async t => {
  let controller;
  const directory = await testWorkspace(t, 'gateway-history', () => controller?.close());
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pem = join(directory, 'trusted.pem');
  await writeFile(pem, publicKey.export({ type: 'spki', format: 'pem' }));
  const bundle = join(directory, 'bundle');
  await mkdir(bundle);
  for (const name of webUiAssets) await writeFile(join(bundle, name), name);
  const releases = [];
  for (const sequence of [1, 2, 3]) {
    const dir = join(directory, 'published-' + sequence);
    const id = await publishGatewayWebUi(bundle, dir, {
      source: 'c'.repeat(40),
      sequence,
      connectorApi: { min: 1, max: 1 },
      privateKey,
    });
    releases.push(join(dir, 'releases', id));
  }
  controller = gatewayWebUi(directory);
  await controller.command(['configure', 'local', pem, '1']);
  await controller.command(['import', releases[0]]);
  const pointer = join(directory, 'web-ui-gateway', 'selection.json');
  const stale = await readFile(pointer);
  await controller.command(['import', releases[1]]);
  await controller.command(['factory']);
  await unlink(pointer);
  await controller.close();
  controller = gatewayWebUi(directory);
  assert.equal((await controller.command(['status'])).issue, 'cacheUnavailable');
  assert.equal(await controller.selection(), undefined);
  await assert.rejects(controller.command(['import', releases[0]]), /replay/);
  await writeFile(pointer, stale);
  assert.equal((await controller.command(['status'])).issue, 'cacheUnavailable');
  await assert.rejects(controller.command(['import', releases[1]]), /replay/);
  // Recovery is explicit, signed, and strictly newer than the surviving floor.
  assert.equal((await controller.command(['import', releases[2]])).highest, 3);
  await controller.command(['configure', 'https://feed.example.test/', pem, '1']);
  await controller.close();
  controller = gatewayWebUi(directory, { request: async () => new Response(null, { status: 503 }) });
  await assert.rejects(controller.command(['refresh']), /unavailable/);
  const failed = await controller.command(['status']);
  assert.equal(failed.issue, 'refreshFailed');
  assert.equal(failed.highest, 3);
  assert.equal(failed.current.sequence, 3);
});
