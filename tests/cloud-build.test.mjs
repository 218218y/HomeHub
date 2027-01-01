// Building the entry site and uploading it: only public files, and only to the configured project.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildCloudWeb } from '../scripts/build-cloud-web.mts';
import { homeSettings } from '../platform/home-settings.mts';
import { testWorkspace } from './workspace.mjs';

test('Cloud build contains only public assets and rejects unsafe configuration without replacing its output', async t => {
  const folder = await testWorkspace(t, 'cloud-build');
  const config = join(folder, 'config.json');
  const value = { cloudOrigin: 'https://homehub.example.test', gatewayOrigin: 'https://lan.example.test:38739' };
  await fs.writeFile(config, JSON.stringify(value));
  const output = await buildCloudWeb(config, folder);
  assert.deepEqual(
    (await fs.readdir(output)).sort(),
    [
      '_headers',
      'connection-paths.js',
      'favicon.svg',
      'heebo-hebrew.woff2',
      'heebo-latin.woff2',
      'homehub-192.png',
      'homehub-512.png',
      'homehub.webmanifest',
      'index.html',
      'remote-desktop.js',
      'site-config.js',
      'site.css',
      'site.js',
    ].sort(),
  );
  const headers = await fs.readFile(join(output, '_headers'), 'utf8');
  assert.match(headers, /^ {2}Strict-Transport-Security: max-age=31536000$/m);
  assert.match(headers, /frame-src https:\/\/lan\.example\.test:38739;/);
  assert.match(headers, /frame-ancestors 'none'/);
  const original = await fs.readFile(join(output, 'site-config.js'), 'utf8');
  for (const gatewayOrigin of [
    'http://lan.example.test:38739',
    'https://other.example.org:38739',
    'https://lan.example.test:38738',
    'https://homehub.example.test:38739',
    'https://lan.example.test:443',
    'https://lan.example.test:38739/x',
  ]) {
    await fs.writeFile(config, JSON.stringify({ ...value, gatewayOrigin }));
    await assert.rejects(buildCloudWeb(config, folder));
    assert.equal(await fs.readFile(join(output, 'site-config.js'), 'utf8'), original);
  }
  await fs.writeFile(config, JSON.stringify({ ...value, gatewayOrigin: 'https://lan.example.test:38740' }));
  assert.equal(await buildCloudWeb(config, folder), output);
  assert.match(await fs.readFile(join(output, 'site-config.js'), 'utf8'), /38740/);
  assert.deepEqual((await fs.readdir(folder)).sort(), ['config.json', 'dist']);
});

test('Cloud dist rejects unrelated files and concurrent builders without deleting previous output', async t => {
  const folder = await testWorkspace(t, 'cloud-dist');
  const config = join(folder, 'config.json');
  await fs.writeFile(
    config,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://home-lan.example.test:38739' }),
  );
  const output = await buildCloudWeb(config, folder);
  assert.equal(output, join(folder, 'dist'));
  const original = await fs.readFile(join(output, 'site-config.js'), 'utf8');
  await fs.writeFile(join(output, 'private.txt'), 'do not delete');
  await assert.rejects(buildCloudWeb(config, folder), /unrelated files/);
  assert.equal(await fs.readFile(join(output, 'private.txt'), 'utf8'), 'do not delete');
  assert.equal(await fs.readFile(join(output, 'site-config.js'), 'utf8'), original);
  await fs.unlink(join(output, 'private.txt'));
  // A build of an earlier version had fewer files.
  await fs.unlink(join(output, 'heebo-latin.woff2'));
  await buildCloudWeb(config, folder);
  assert.ok((await fs.readdir(output)).includes('heebo-latin.woff2'));
  // Without the two files that only a build writes, the folder may belong to another tool.
  await fs.unlink(join(output, '_headers'));
  await assert.rejects(buildCloudWeb(config, folder), /unrelated files/);
  await fs.writeFile(join(output, '_headers'), '');
  await buildCloudWeb(config, folder, async () => {
    await assert.rejects(buildCloudWeb(config, folder), { code: 'EEXIST' });
  });
  assert.deepEqual((await fs.readdir(folder)).sort(), ['config.json', 'dist']);
});

test('Cloud deployment validates account project and production domain, uploads only isolated public assets and fails closed', async t => {
  const { deployCloudWeb, deploySettings, productionBranch, snapshotPublicFiles, wranglerArgs } =
    await import('../scripts/deploy-cloud-web.mts');
  const { publicFiles } = await import('../scripts/cloud-web-artifact.mts');
  const folder = await testWorkspace(t, 'cloud-deploy');
  const configPath = join(folder, 'cloud.json'),
    deployConfigPath = join(folder, 'deploy.json');
  const cloudOrigin = 'https://home.example.test',
    gatewayOrigin = 'https://home-lan.example.test:38739';
  const settings = { accountId: 'a'.repeat(32), projectName: 'homehub-test' };
  // Regression: both credential parsing and deploy validation used to reject
  // an opaque Bearer token with dots or more than 512 characters.
  const token = 'synthetic.' + 'x'.repeat(600) + '.signature';
  await fs.writeFile(configPath, JSON.stringify({ cloudOrigin, gatewayOrigin }));
  await fs.writeFile(deployConfigPath, JSON.stringify(settings));
  await fs.writeFile(join(folder, 'private.txt'), token);
  const good = {
    name: settings.projectName,
    source: null,
    domains: ['homehub-test.pages.dev', 'home.example.test'],
    production_branch: 'main',
  };
  let project = good,
    calls = 0,
    runFails = false,
    captured;
  const request = async (url, options) => {
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/pages/projects/${settings.projectName}`,
    );
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return { ok: true, json: async () => ({ success: true, result: project }) };
  };
  const run = async (args, cwd, env) => {
    calls++;
    captured = cwd;
    assert.deepEqual(args, wranglerArgs(settings.projectName, 'main'));
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, settings.accountId);
    assert.equal(env.CLOUDFLARE_API_TOKEN, token);
    assert.deepEqual(await fs.readdir(cwd), ['site']);
    const assets = (await fs.readdir(join(cwd, 'site'))).sort();
    assert.deepEqual(assets, [...publicFiles].sort());
    for (const name of assets) {
      const data = await fs.readFile(join(cwd, 'site', name));
      assert.deepEqual(data, await fs.readFile(join(folder, 'dist', name)));
      assert.equal(data.includes(token), false);
    }
    if (runFails) throw new Error('simulated upload failure');
  };
  const options = { configPath, deployConfigPath, workspace: folder, token, request, run };
  assert.equal(await deployCloudWeb(options), cloudOrigin);
  assert.equal(calls, 1);
  await assert.rejects(fs.stat(captured), { code: 'ENOENT' });
  for (const invalid of [
    { ...good, domains: ['other.example.test'] },
    { ...good, source: { type: 'github' } },
    { ...good, name: 'wrong' },
    { ...good, production_branch: '--wrong' },
  ]) {
    project = invalid;
    await assert.rejects(deployCloudWeb(options), /Direct Upload/);
  }
  assert.equal(calls, 1);
  project = good;
  await assert.rejects(deployCloudWeb({ ...options, request: async () => ({ ok: false, status: 403 }) }), /403/);
  assert.throws(() => deploySettings({ ...settings, projectName: 'x & whoami' }));
  assert.equal(productionBranch(good, settings, cloudOrigin), 'main');
  runFails = true;
  await assert.rejects(deployCloudWeb(options), /simulated upload failure/);
  assert.equal(calls, 2);
  await assert.rejects(fs.stat(captured), { code: 'ENOENT' });
  assert.equal((await fs.readdir(join(folder, 'dist'))).length, publicFiles.length);
  await fs.writeFile(join(folder, 'dist', 'secret.json'), token);
  await assert.rejects(snapshotPublicFiles(join(folder, 'dist'), join(folder, 'unsafe')), /Unexpected content/);
  assert.equal(await fs.readFile(join(folder, 'private.txt'), 'utf8'), token);
});

test('Wrangler OAuth and API token are accepted without exposing credential output; account discovery is unambiguous', async () => {
  const { authToken, discoverProject, productionBranch, deploySettings } =
    await import('../scripts/deploy-cloud-web.mts');
  const token = 'cfoat_' + 'x'.repeat(40),
    cloud = 'https://home.example.test';
  const good = { name: 'home', source: null, domains: ['home.example.test'], production_branch: 'main' };
  for (const type of ['oauth', 'api_token']) {
    for (const credential of [token, 'synthetic.' + 'x'.repeat(600) + '.signature', 'opaque~+/==', 'a']) {
      assert.equal(authToken(JSON.stringify({ type, token: credential })), credential);
    }
  }
  for (const malformed of [
    'not json',
    JSON.stringify({ type: 'api_key', key: token }),
    JSON.stringify({ type: token, token }),
    JSON.stringify({ type: 'oauth', token: 'too short' }),
    JSON.stringify({ type: 'oauth', token: token + '\n' }),
    JSON.stringify({ type: 'oauth', token: token + '\r\nInjected: yes' }),
    JSON.stringify({ type: 'oauth', token: '' }),
    JSON.stringify({ type: 'oauth', token: null }),
  ]) {
    assert.throws(
      () => authToken(malformed),
      error => !error.message.includes(token),
    );
  }
  assert.throws(() => authToken(JSON.stringify({ type: 'api_key', key: token })), /Global API Key/);
  assert.throws(() => authToken(JSON.stringify({ type: 'oauth', token: '' })), /missing or malformed Bearer/);
  assert.throws(() => authToken('not json'), /non-JSON/);
  assert.throws(() => authToken(JSON.stringify({ type: 'unknown', token })), /unsupported authentication type/);
  const accounts = [{ id: 'a'.repeat(32) }, { id: 'b'.repeat(32) }];
  let duplicate = false,
    missing = false;
  const request = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    if (url.includes('/accounts?'))
      return { ok: true, json: async () => ({ success: true, result: accounts, result_info: { total_pages: 1 } }) };
    if (missing || (!duplicate && url.includes(accounts[0].id))) return { ok: false, status: 404 };
    return { ok: true, json: async () => ({ success: true, result: good }) };
  };
  const settings = deploySettings({ projectName: 'home' });
  const found = await discoverProject(settings, cloud, token, request);
  assert.equal(found.settings.accountId, accounts[1].id);
  assert.equal(productionBranch(found.project, found.settings, cloud), 'main');
  duplicate = true;
  await assert.rejects(discoverProject(settings, cloud, token, request), /exactly one/);
  missing = true;
  await assert.rejects(discoverProject(settings, cloud, token, request), /exactly one/);
  await assert.rejects(
    discoverProject(settings, cloud, token, async () => ({ ok: false, status: 403 })),
    /403/,
  );
});

test('Cloud build keeps apps in a sandboxed frame and delegates only the configured gateway', async t => {
  const folder = await testWorkspace(t, 'cloud-navigation');
  const config = join(folder, 'cloud.json');
  await fs.writeFile(
    config,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://lan.example.test:38739' }),
  );
  const output = await buildCloudWeb(config, folder);
  const html = await fs.readFile(join(output, 'index.html'), 'utf8');
  const sandbox = /sandbox="([^"]+)"/.exec(html)[1].split(' ');
  // A link of an application opens an ordinary tab, but nothing in the frame may move the site itself.
  assert.deepEqual(sandbox, [
    'allow-scripts',
    'allow-same-origin',
    'allow-forms',
    'allow-downloads',
    'allow-popups',
    'allow-popups-to-escape-sandbox',
  ]);
  assert.doesNotMatch(html, /allowfullscreen/);
  assert.match(html, /id="connection-header"/);
  const css = await fs.readFile(join(output, 'site.css'), 'utf8');
  assert.match(html, /id="homehub-shell"/);
  assert.match(html, /id="homehub-content"/);
  assert.match(css, /#homehub-content > #gateway\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*height:\s*100dvh/);
  assert.doesNotMatch(css, /(?:^|[},])\s*iframe\s*\{/m);
  assert.doesNotMatch(css, /(?:^|[},])\s*\[hidden\]\s*\{/m);
  const headers = await fs.readFile(join(output, '_headers'), 'utf8');
  assert.match(headers, /default-src 'self';/);
  assert.match(headers, /worker-src 'none'/);
  assert.match(html, /<template id="gateway-template">\s*<iframe/);
  assert.match(headers, /clipboard-write=\(self "https:\/\/lan\.example\.test:38739"\)/);
  assert.match(headers, /microphone=\(self "https:\/\/lan\.example\.test:38739"\)/);
  assert.match(headers, /loopback-network=\(self "https:\/\/lan\.example\.test:38739"\)/);
});

test('Default cloud site configuration is present in source and matches the deployed domain', async () => {
  const { readCloudConfig } = await import('../scripts/build-cloud-web.mts');
  const config = await readCloudConfig(new URL('../config/cloud-web.example.json', import.meta.url));
  assert.deepEqual(config, {
    cloudOrigin: 'https://home.bargig-furniture.com',
    gateways: {
      local: 'https://home-lan.bargig-furniture.com:38739',
      remote: 'https://home-remote.bargig-furniture.com:38739',
    },
    preferredOrder: ['remote', 'local'],
    localHome: 'http://127.0.0.1:38732/',
  });
  // The installation and the gateway page name the same computer as the site.
  assert.equal(homeSettings.site, config.cloudOrigin);
  assert.equal(homeSettings.homeComputer, new URL(config.gateways.remote).hostname);
});

test('Cloud build validates the preferred path order and the local Hub address and publishes them to the site', async t => {
  const { readCloudConfig } = await import('../scripts/build-cloud-web.mts');
  const folder = await testWorkspace(t, 'cloud-order');
  const config = join(folder, 'config.json');
  const gateways = { local: 'https://home-lan.example.test:38739', remote: 'https://home-remote.example.test:38739' };
  const read = async value => {
    await fs.writeFile(config, JSON.stringify(value));
    return readCloudConfig(config);
  };
  const base = { cloudOrigin: 'https://home.example.test', gateways };
  // Without the field the earlier order stays: local first.
  assert.deepEqual((await read(base)).preferredOrder, ['local', 'remote']);
  assert.deepEqual((await read({ ...base, preferredOrder: ['remote', 'local'] })).preferredOrder, ['remote', 'local']);
  assert.deepEqual(
    (await read({ ...base, preferredOrder: ['remote'] })).preferredOrder,
    ['remote', 'local'],
    'an unlisted path comes last',
  );
  assert.deepEqual(
    await read({ cloudOrigin: base.cloudOrigin, gatewayOrigin: gateways.local, localHome: 'http://localhost:39732/' }),
    {
      cloudOrigin: base.cloudOrigin,
      gateways: { local: gateways.local },
      preferredOrder: ['local'],
      localHome: 'http://localhost:39732/',
    },
  );
  for (const preferredOrder of [[], ['remote', 'remote'], ['local', 'tailnet'], 'remote', [1], null]) {
    await assert.rejects(read({ ...base, preferredOrder }), /preferredOrder/);
  }
  await assert.rejects(
    read({ cloudOrigin: base.cloudOrigin, gateways: { local: gateways.local }, preferredOrder: ['remote', 'local'] }),
    /preferredOrder/,
  );
  for (const localHome of [
    'https://127.0.0.1:38732/',
    'http://192.168.1.20:38732/',
    'http://127.0.0.1/',
    'http://127.0.0.1:38732/home',
    'http://127.0.0.1:38732',
    'http://user@127.0.0.1:38732/',
    'http://127.0.0.1:38732/?x=1',
    38732,
  ]) {
    await assert.rejects(read({ ...base, localHome }), /localHome/);
  }
  await assert.rejects(read({ ...base, extra: true }), /Invalid cloud web configuration/);
  await assert.rejects(read({ ...base, gatewayOrigin: gateways.local }), /Invalid cloud web configuration/);
  await fs.writeFile(config, JSON.stringify({ ...base, preferredOrder: ['remote', 'local'] }));
  const output = await buildCloudWeb(config, folder);
  const published = await fs.readFile(join(output, 'site-config.js'), 'utf8');
  assert.match(published, /export const preferredOrder = Object\.freeze\(\["remote","local"\]\);/);
  assert.match(published, /export const localHome = "http:\/\/127\.0\.0\.1:38732\/";/);
  // The local Hub is reached by a plain link: it is neither probed nor framed by the site.
  const headers = await fs.readFile(join(output, '_headers'), 'utf8');
  assert.doesNotMatch(headers, /127\.0\.0\.1|localhost/);
});

test('Cloud artifact verifies actual navigation paths, manifest icons and generated configuration', async t => {
  const { verifyCloudArtifact } = await import('../scripts/cloud-web-artifact.mts');
  const folder = await testWorkspace(t, 'cloud-artifact');
  const config = join(folder, 'config.json');
  await fs.writeFile(
    config,
    JSON.stringify({
      cloudOrigin: 'https://home.example.test',
      gateways: { local: 'https://home-lan.example.test:38739', remote: 'https://home-remote.example.test:38739' },
    }),
  );
  const { readCloudConfig } = await import('../scripts/build-cloud-web.mts');
  const origins = await readCloudConfig(config);
  const output = await buildCloudWeb(config, folder);
  const receipt = await verifyCloudArtifact(output, origins);
  await assert.rejects(
    verifyCloudArtifact(output, { ...origins, preferredOrder: ['remote', 'local'] }),
    /configuration mismatch/,
  );
  await assert.rejects(
    verifyCloudArtifact(output, { ...origins, gateways: { local: origins.gateways.local } }),
    /configuration mismatch/,
  );
  assert.equal(Object.keys(receipt).length, 13);
  const edits = [
    ['index.html', bytes => bytes.toString().replace('/site.js', '/missing.js'), /public path/],
    [
      'homehub.webmanifest',
      bytes => bytes.toString().replace('"start_url": "/"', '"start_url": "/missing"'),
      /install manifest/,
    ],
    [
      'homehub-192.png',
      bytes => {
        const altered = Buffer.from(bytes);
        altered.writeUInt32BE(512, 16);
        return altered;
      },
      /cloud icon/,
    ],
    ['site-config.js', bytes => bytes.toString().replace('38739', '38740'), /configuration mismatch/],
    ['_headers', bytes => bytes.toString().replace('frame-ancestors', 'unsafe-ancestors'), /configuration mismatch/],
    ['site.js', bytes => bytes.toString().replace('./site-config.js', './missing.js'), /configuration import/],
    ['site.js', bytes => bytes.toString().replace('./connection-paths.js', './missing.js'), /configuration import/],
    [
      'connection-paths.js',
      bytes => bytes.toString().replace('./site-config.js', './missing.js'),
      /configuration import/,
    ],
  ];
  for (const [name, edit, error] of edits) {
    const file = join(output, name);
    const original = await fs.readFile(file);
    await fs.writeFile(file, edit(original));
    await assert.rejects(verifyCloudArtifact(output, origins), error);
    await fs.writeFile(file, original);
  }
  assert.deepEqual(await verifyCloudArtifact(output, origins), receipt);
});

test('Cloud upload snapshot refuses changed public bytes even when filenames are unchanged', async t => {
  const { snapshotPublicFiles } = await import('../scripts/cloud-web-artifact.mts');
  const folder = await testWorkspace(t, 'cloud-snapshot');
  const config = join(folder, 'config.json');
  await fs.writeFile(
    config,
    JSON.stringify({ cloudOrigin: 'https://home.example.test', gatewayOrigin: 'https://home-lan.example.test:38739' }),
  );
  await buildCloudWeb(config, folder, async (output, _origins, receipt) => {
    const file = join(output, 'site.js');
    const original = await fs.readFile(file);
    await fs.appendFile(file, '\n// changed after build\n');
    await assert.rejects(snapshotPublicFiles(output, join(folder, 'rejected'), receipt), /changed after verification/);
    await assert.rejects(fs.stat(join(folder, 'rejected')), { code: 'ENOENT' });
    await fs.writeFile(file, original);
    await snapshotPublicFiles(output, join(folder, 'accepted'), receipt);
    assert.deepEqual(await fs.readFile(join(folder, 'accepted', 'site.js')), original);
  });
});
