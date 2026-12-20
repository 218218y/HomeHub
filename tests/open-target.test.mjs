import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayConfiguration, noGateway } from '../platform/gateway-listeners.mts';
import { chooseOpenTarget, readOpenPin, saveOpenPin } from '../platform/open-target.mts';
import { testWorkspace } from './workspace.mjs';

const local = 'http://127.0.0.1:38732/';
const cloudOrigin = 'https://home.example.test';
const site = cloudOrigin + '/';
const thisPc = { enabled: true, scope: 'this-pc', address: '127.0.0.1', hostname: 'home-lan.example.test', port: 38739,
  subnets: ['127.0.0.1/32'], tlsSource: 'acme', cloudOrigin };
const remote = { enabled: true, scope: 'tailnet', address: '100.80.1.20', hostname: 'home-remote.example.test', port: 38739,
  interfaceName: 'Tailscale', tlsSource: 'acme', subnets: ['100.80.1.21/32'], cloudOrigin };
const homeLan = { enabled: true, address: '192.168.1.20', hostname: 'home-lan.example.test', port: 38739, subnets: ['192.168.1.0/24'], cloudOrigin };
const gateways = listeners => gatewayConfiguration({ gateways: { format: 2, listeners } });
const open = (pin, configuration, ...listening) => chooseOpenTarget(pin, local, configuration, new Set(listening));
const expected = (pin, target, reason, check = false, configured = site) =>
  ({ pin, target, url: target === 'site' ? site : local, local, site: configured, check, reason });

test('the shortcut opens the site only through this computer\'s own listening gateway, and checks it first', () => {
  const both = gateways({ local: thisPc, remote });
  assert.deepEqual(open('auto', both, 'local', 'remote'), expected('auto', 'site', 'thisPcGateway', true));
  assert.deepEqual(open('auto', gateways({ local: thisPc }), 'local'), expected('auto', 'site', 'thisPcGateway', true));
  // Configured but not listening now (no certificate yet, port taken): the site could not reach this computer.
  assert.deepEqual(open('auto', both, 'remote'), expected('auto', 'local', 'gatewayDown'));
  assert.deepEqual(open('auto', both), expected('auto', 'local', 'gatewayDown'));
  // The legacy single listener is "local" too.
  assert.deepEqual(open('auto', gatewayConfiguration({ lan: thisPc }), 'local'), expected('auto', 'site', 'thisPcGateway', true));
  // The home computer serving its network, or a computer reached only through Tailscale, stays local by itself.
  assert.deepEqual(open('auto', gateways({ local: homeLan }), 'local'), expected('auto', 'local', 'noThisPcGateway'));
  assert.deepEqual(open('auto', gateways({ remote }), 'remote'), expected('auto', 'local', 'noThisPcGateway'));
  assert.deepEqual(open('auto', gateways({ local: thisPc, tablet: { ...thisPc, hostname: 'home-tablet.example.test', port: 38740 } }), 'tablet'),
    expected('auto', 'local', 'gatewayDown'));
  // No site anywhere: no gateway, a disabled one, a broken one, or one the site does not frame.
  for (const configuration of [noGateway, gateways({ local: { ...thisPc, enabled: false } }), gateways({ local: { ...thisPc, port: 'x' } }),
    gateways({ remote: { ...remote, hostname: 'hub.example-tailnet.ts.net', tlsSource: 'tailscale', cloudOrigin: undefined } })]) {
    assert.deepEqual(open('auto', configuration, 'local', 'remote'), expected('auto', 'local', 'noSite', false, null));
    assert.deepEqual(open('site', configuration, 'local', 'remote'), expected('site', 'local', 'noSite', false, null));
  }
});

test('a pin keeps this computer on the local address, or on the configured site without the checks', () => {
  const both = gateways({ local: thisPc, remote });
  assert.deepEqual(open('local', both, 'local'), expected('local', 'local', 'pinnedLocal'));
  assert.deepEqual(open('local', noGateway), expected('local', 'local', 'pinnedLocal', false, null));
  for (const configuration of [both, gateways({ local: homeLan }), gateways({ remote })]) {
    assert.deepEqual(open('site', configuration), expected('site', 'site', 'pinnedSite'));
  }
});

test('the pin is one word per computer; auto removes it and anything unreadable is auto', async t => {
  const directory = await testWorkspace(t, 'open-target');
  const file = join(directory, 'state', 'open-target.json');
  await fs.mkdir(join(directory, 'state'));
  assert.equal(await readOpenPin(file), 'auto');
  assert.equal(await saveOpenPin(file, 'site'), 'site');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { pin: 'site' });
  assert.equal(await readOpenPin(file), 'site');
  assert.equal(await saveOpenPin(file, 'local'), 'local');
  assert.equal(await readOpenPin(file), 'local');
  for (const value of ['', 'Site', 'remote', 'auto ', '__proto__']) {
    await assert.rejects(saveOpenPin(file, value), error => error.expose === true && error.message === 'Use open-target local, site or auto.');
  }
  assert.equal(await readOpenPin(file), 'local');
  assert.equal(await saveOpenPin(file, 'auto'), 'auto');
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  assert.equal(await saveOpenPin(file, 'auto'), 'auto');
  for (const content of ['{', '"site"', '[]', 'null', '{"pin":"remote"}', '{"pin":"site","extra":1}', '{"pin":1}']) {
    await fs.writeFile(file, content);
    assert.equal(await readOpenPin(file), 'auto', content);
  }
  await fs.rm(file);
  await fs.mkdir(file);
  assert.equal(await readOpenPin(file), 'auto');
});
