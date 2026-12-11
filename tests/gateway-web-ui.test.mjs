import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gatewayAccess } from '../platform/gateway-access.mjs';
import { gatewayWebUi } from '../platform/gateway-web-ui.mjs';
import { listenGateway } from '../platform/gateway.mts';
import { signWebUi } from '../platform/web-ui-release.mjs';
import { publishGatewayWebUi } from '../scripts/publish-web-ui.mjs';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';

test('installed HTTPS gateway activates authenticated, compatible signed dashboards and recovers without replay', { timeout: 60000 }, async t => {
  let gateway, controller, access;
  const directory = await testWorkspace(t, 'signed-gateway', async () => {
    access?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    await controller?.close();
  });
  const ca = await testCertificate(directory);
  const bundle = join(directory, 'bundle');
  await promisify(execFile)(process.execPath, ['hub/build-gateway.mjs', bundle], { windowsHide: true });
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
  let offered = second, replacement, missing;
  const request = async (input, options) => {
    assert.equal(input.origin, 'https://feed.example.test');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    const path = input.pathname.slice('/homehub/'.length);
    assert.ok(!path.includes('..'));
    visited.push(path);
    if (missing && path.endsWith(missing)) return new Response(null, { status: 404 });
    const bytes = replacement?.get(path) ?? await readFile(join(offered.dir, path));
    return new Response(bytes);
  };
  controller = gatewayWebUi(directory, { request });
  access = await gatewayAccess(directory);
  const viewer = await access.update('set', 'viewer', 'view', 'camera');
  const settings = { address: '127.0.0.1', hostname: 'localhost', port: 0, origin: '',
    homeOrigin: 'http://127.0.0.1:38732', accepts: address => address === '127.0.0.1' };
  const resources = { target: () => null, status: () => [], webUi: controller };
  gateway = await listenGateway(settings, directory, access, resources);
  settings.origin = 'https://localhost:' + gateway.address().port;

  const send = (path, { method = 'GET', headers, body } = {}) => new Promise((resolve, reject) => {
    const req = httpsRequest(settings.origin + path, { ca, family: 4, agent: false, method,
      headers: { ...body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', part => chunks.push(part));
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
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
  assert.ok(initial.includes('src="/portal.js"'));
  assert.match((await send('/portal.js')).bytes.toString(), /dashboardBase \+ 'gateway-home\.js'/);
  assert.match((await send(base(first) + 'gateway-style.css')).bytes.toString(), /signed sequence 1/);
  assert.equal((await send(base(first) + 'gateway-home.js')).code, 401);
  const login = await send('/session', { method: 'POST', headers: { Origin: settings.origin, 'X-HomeHub-LAN': 'portal' },
    body: JSON.stringify({ name: 'viewer', key: viewer.accessKey }),
  });
  assert.equal(login.code, 200);
  const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
  assert.deepEqual(JSON.parse((await send('/api/v1/status', { headers })).bytes), { apiVersion: 1, role: 'view', apps: [] });
  assert.deepEqual((await send(base(first) + 'gateway-home.js', { headers })).bytes, await readFile(join(first.release, 'gateway-home.js')));
  const head = await send(base(first) + 'gateway-icons.svg', { method: 'HEAD' });
  assert.equal(head.code, 200);
  assert.equal(head.bytes.length, 0);
  assert.equal(Number(head.headers['content-length']), (await readFile(join(first.release, 'gateway-icons.svg'))).length);
  assert.equal((await send(base(first) + 'gateway-home.js', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).code, 403);
  for (const name of ['web-ui.sig', 'portal.js', 'gateway-style.css?v=1']) {
    assert.equal((await send(base(first) + name, { headers })).code, 404);
  }

  missing = 'gateway-icons.svg';
  await assert.rejects(controller.command(['refresh']), /unavailable/);
  assert.equal(await page(), initial);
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
});
