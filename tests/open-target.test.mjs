import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayConfiguration, noGateway } from '../platform/gateway-listeners.mts';
import { homeSettings, parseHomeSettings } from '../platform/home-settings.mts';
import { chooseOpenTarget, readOpenPin, saveOpenPin } from '../platform/open-target.mts';
import { testWorkspace } from './workspace.mjs';

const local = 'http://127.0.0.1:38732/';
const cloudOrigin = 'https://home.example.test';
const site = cloudOrigin + '/';
const thisPc = {
  enabled: true,
  scope: 'this-pc',
  address: '127.0.0.1',
  hostname: 'home-lan.example.test',
  port: 38739,
  subnets: ['127.0.0.1/32'],
  tlsSource: 'acme',
  cloudOrigin,
};
const remote = {
  enabled: true,
  scope: 'tailnet',
  address: '100.80.1.20',
  hostname: 'home-remote.example.test',
  port: 38739,
  interfaceName: 'Tailscale',
  tlsSource: 'acme',
  subnets: ['100.80.1.21/32'],
  cloudOrigin,
};
const homeLan = {
  enabled: true,
  address: '192.168.1.20',
  hostname: 'home-lan.example.test',
  port: 38739,
  subnets: ['192.168.1.0/24'],
  cloudOrigin,
};
const gateways = listeners => gatewayConfiguration({ format: 2, listeners });
const open = (pin, configuration) => chooseOpenTarget(pin, local, configuration);
const expected = (pin, target, reason, check = false, configured = site) => ({
  pin,
  target,
  url: target === 'site' ? site : local,
  local,
  site: configured,
  check,
  reason,
});

test('the shortcut checks the site regardless of gateway configuration', () => {
  for (const configuration of [
    gateways({ local: thisPc, remote }),
    gateways({ local: thisPc }),
    gateways({ local: thisPc }),
    gateways({ local: homeLan }),
    gateways({ remote }),
  ]) {
    assert.deepEqual(open('auto', configuration), expected('auto', 'site', 'sitePreferred', true));
  }
  // A new installation, disabled gateway or invalid configuration still uses the default site.
  for (const configuration of [
    noGateway,
    gateways({ local: { ...thisPc, enabled: false } }),
    gateways({ local: { ...thisPc, port: 'x' } }),
    gateways({
      remote: { ...remote, hostname: 'hub.example-tailnet.ts.net', tlsSource: 'tailscale', cloudOrigin: undefined },
    }),
  ]) {
    const defaultSite = homeSettings.site + '/';
    assert.deepEqual(open('auto', configuration), {
      pin: 'auto',
      target: 'site',
      url: defaultSite,
      local,
      site: defaultSite,
      check: true,
      reason: 'sitePreferred',
    });
    assert.deepEqual(open('site', configuration), {
      pin: 'site',
      target: 'site',
      url: defaultSite,
      local,
      site: defaultSite,
      check: false,
      reason: 'pinnedSite',
    });
  }
});

test('a pin keeps this computer on the local address, or on the configured site without the checks', () => {
  const both = gateways({ local: thisPc, remote });
  assert.deepEqual(open('local', both), expected('local', 'local', 'pinnedLocal'));
  assert.deepEqual(open('local', noGateway), expected('local', 'local', 'pinnedLocal', false, homeSettings.site + '/'));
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
    await assert.rejects(
      saveOpenPin(file, value),
      error => error.expose === true && error.message === 'Use open-target local, site or auto.',
    );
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

test('the addresses of the home are canonical HTTPS origins, and nothing else is accepted', () => {
  const addresses = {
    site: 'https://home.example.com',
    homeComputer: 'home-remote.example.com',
    cloudProject: `https://${'a'.repeat(20)}.supabase.co`,
  };
  const valid = { format: 1, ...addresses };
  assert.deepEqual(parseHomeSettings(valid), addresses);
  for (const change of [
    { format: 2 },
    { site: 'http://home.example.com' },
    { site: 'https://home.example.com/path' },
    { site: undefined },
    { homeComputer: undefined },
    { homeComputer: 'home-remote.example.com:3389' },
    { homeComputer: 'home /admin' },
    { cloudProject: 'https://project.example.com' },
    { cloudProject: valid.cloudProject + '/' },
    { key: 'secret' },
  ])
    assert.throws(() => parseHomeSettings({ ...valid, ...change }), JSON.stringify(change));
});
