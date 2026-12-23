import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { release, seal, sha256 } from '../platform/integrity.mts';
import { testCertificate } from './tls-fixture.mjs';
import { testWorkspace } from './workspace.mjs';
import { PortReader } from '../platform/port-reader.mts';
import { releaseSigner } from './release-signature-fixture.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));
const distribution = resolve(process.env.HOMEHUB_TEST_DISTRIBUTION || source);
const exec = promisify(execFile);
const artifact = async id =>
  join(distribution, 'artifacts', (await fs.readFile(join(distribution, 'artifacts', id + '.latest'), 'utf8')).trim());
const id = () => crypto.randomUUID().replaceAll('-', '');
const visualReport = process.env.HOMEHUB_PACKAGED_DISPLAY_REPORT;

async function recordDisplay(page, name, selector) {
  const result = await page
    .locator(selector)
    .first()
    .evaluate(element => ({
      rect: element.getBoundingClientRect().toJSON(),
      viewport: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      theme: document.documentElement.dataset.theme,
      root: getComputedStyle(document.documentElement).backgroundColor,
      body: getComputedStyle(document.body).backgroundColor,
    }));
  if (visualReport) {
    await fs.mkdir(visualReport, { recursive: true });
    await fs.writeFile(join(visualReport, name + '.json'), JSON.stringify(result, null, 2));
    if (name !== 'portal-login') await page.screenshot({ path: join(visualReport, name + '.png'), timeout: 8000 });
  }
  return result;
}

async function assertNoHorizontalOverflow(page) {
  const { layoutWidth, scrollWidth } = await page.locator('html').evaluate(root => ({
    layoutWidth: root.getBoundingClientRect().width,
    scrollWidth: root.scrollWidth,
  }));
  // The root's layout box excludes the reserved vertical scrollbar gutter.
  assert.ok(
    scrollWidth <= Math.ceil(layoutWidth),
    `Horizontal overflow at ${new URL(page.url()).pathname}: ${scrollWidth}px in a ${layoutWidth}px layout`,
  );
}

async function windowsPortOwners(platform) {
  const { stdout } = await exec(join(platform, 'HomeHub-Job.exe'), ['--ports'], {
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function reserve(keys) {
  // Port zero selects the Windows dynamic client range. Use available service
  // ports so test reservations do not compete with outbound connections after release.
  const dynamic = await Promise.all(
    ['ipv4', 'ipv6'].flatMap(family =>
      ['tcp', 'udp'].map(async protocol => {
        const { stdout } = await exec('netsh.exe', ['int', family, 'show', 'dynamicport', protocol], {
          windowsHide: true,
        });
        const [start, count] = [...stdout.matchAll(/:\s*(\d+)[ \t]*\r?$/gm)].map(match => Number(match[1]));
        assert.ok(
          Number.isInteger(start) && Number.isInteger(count) && start >= 1 && count >= 1 && start + count <= 65536,
        );
        return { start, end: start + count };
      }),
    ),
  );
  const occupied = new Set((await windowsPortOwners(await artifact('platform'))).map(row => row.port));
  const close = [];
  const ports = {};
  try {
    for (const key of keys) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const port = randomInt(20000, 49152);
        if (occupied.has(port) || dynamic.some(({ start, end }) => port >= start && port < end)) continue;
        const tcp = createServer();
        try {
          tcp.listen({ host: '127.0.0.1', port, exclusive: true });
          await once(tcp, 'listening');
          if (key === 'webrtc') {
            const udp = createSocket('udp4');
            try {
              udp.bind({ address: '127.0.0.1', port, exclusive: true });
              await once(udp, 'listening');
              close.push(() => new Promise(resolve => udp.close(resolve)));
            } catch (error) {
              udp.close();
              throw error;
            }
          }
          close.push(() => new Promise(resolve => tcp.close(resolve)));
          ports[key] = port;
          occupied.add(port);
          break;
        } catch (error) {
          if (tcp.listening) await new Promise(resolve => tcp.close(resolve));
          if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
        }
      }
      assert.ok(ports[key], `Could not reserve an available ${key} service port`);
    }
  } finally {
    await Promise.all(close.map(releasePort => releasePort()));
  }
  return ports;
}

async function verifyWindowsPortOwners(platform) {
  const endpoints = [
    { protocol: 'TCP', address: '127.0.0.1', socket: createServer() },
    { protocol: 'TCP', address: '::1', socket: createServer() },
    { protocol: 'UDP', address: '127.0.0.1', socket: createSocket('udp4') },
    { protocol: 'UDP', address: '::1', socket: createSocket('udp6') },
  ];
  const open = [];
  const persistent = new PortReader(join(platform, 'HomeHub-Job.exe'));
  try {
    for (const { protocol, address, socket } of endpoints) {
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        if (protocol === 'TCP') socket.listen(0, address, resolve);
        else socket.bind(0, address, resolve);
      });
      open.push(socket);
    }
    for (const rows of [await windowsPortOwners(platform), await persistent.read(), await persistent.read()]) {
      for (const { protocol, address, socket } of endpoints) {
        const port = socket.address().port;
        assert.ok(
          rows.some(
            row =>
              row.protocol === protocol &&
              row.port === port &&
              row.pid === process.pid &&
              row.loopback === (address === '127.0.0.1'),
          ),
          `${protocol} ${address} on port ${port}`,
        );
      }
    }
    const closed = endpoints[0].socket;
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    open.splice(open.indexOf(closed), 1);
    assert.ok(
      !(await persistent.read()).some(row => row.protocol === 'TCP' && row.port === port && row.pid === process.pid),
      'The persistent Windows helper must observe a closed listener on its next request',
    );
  } finally {
    persistent.close();
    await Promise.all(open.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

test(
  'packaged publisher policy covers install, update, repair, rollback and portable restore',
  { timeout: 180000 },
  async t => {
    let close;
    const workspace = await testWorkspace(t, 'lifecycle', () => close?.());
    const bundle = join(workspace, 'distribution');
    const packages = join(bundle, 'artifacts');
    const data = join(workspace, 'data');
    const install = join(workspace, 'install');
    const env = { ...process.env, HOMEHUB_DATA: data, HOMEHUB_INSTALL: install, HOMEHUB_TEST_LOCAL_ONLY: '1' };
    const options = { cwd: workspace, env, windowsHide: true };
    const signer = await releaseSigner(workspace);
    await fs.mkdir(packages, { recursive: true });
    await fs.mkdir(data);
    await fs.writeFile(join(data, 'release-publisher.sha256'), signer.pin);
    await fs.writeFile(join(data, 'homehub.json'), JSON.stringify({ ports: await reserve(['hub']) }));
    await fs.cp(join(distribution, 'scripts'), join(bundle, 'scripts'), { recursive: true });
    await fs.copyFile(join(source, 'windows', 'DistributionTrust.cs'), join(bundle, 'scripts', 'DistributionTrust.cs'));
    const namedPackages = {};
    for (const component of ['platform', 'hub']) {
      const original = await artifact(component);
      const record = await release(original, component);
      const name = component + '-' + record.buildId;
      const folder = join(packages, name);
      await fs.cp(original, folder, { recursive: true });
      await signer.sign(join(folder, 'release.json'));
      await fs.writeFile(join(packages, component + '.latest'), name);
      namedPackages[component] = { name, folder, record };
    }
    const ps = (script, ...args) =>
      exec(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(bundle, 'scripts', script + '.ps1'),
          ...args,
          '-PackagesOnly',
        ],
        options,
      );
    const platform = join(install, 'runtime', namedPackages.platform.record.buildId);
    const cli = async (command, ...args) =>
      JSON.parse(
        (
          await exec(
            join(platform, 'node.exe'),
            ['--no-warnings', join(platform, 'cli.mjs'), command, ...args],
            options,
          )
        ).stdout,
      );
    close = async () => {
      await cli('shutdown').catch(() => {});
      await cli('wait-exit').catch(() => {});
    };
    await ps('Install', 'hub');
    await fs.access(join(data, 'release-production'));
    assert.equal((await cli('status')).apps[0].status, 'ready');

    const unsigned = await artifact('hub');
    for (const command of ['install', 'update', 'repair']) {
      await assert.rejects(cli(command, 'hub', unsigned), /publisher verification/);
    }
    const unsignedPlatform = join(packages, 'platform-' + id());
    await fs.cp(namedPackages.platform.folder, unsignedPlatform, { recursive: true });
    await fs.unlink(join(unsignedPlatform, 'release.json.p7s'));
    await fs.writeFile(join(packages, 'platform.latest'), 'platform-' + unsignedPlatform.split('platform-').at(-1));
    await assert.rejects(ps('Update', 'platform'), /signature is missing/);
    await fs.writeFile(join(packages, 'platform.latest'), namedPackages.platform.name);

    const next = join(workspace, 'signed-hub');
    await fs.cp(namedPackages.hub.folder, next, { recursive: true });
    await seal(next, { ...namedPackages.hub.record, buildId: id() });
    await signer.sign(join(next, 'release.json'));
    const updated = await cli('update', 'hub', next);
    const original = await cli('rollback', 'hub');
    assert.equal(original.buildId, namedPackages.hub.record.buildId);
    const previousSignature = join(install, 'releases', 'hub', updated.buildId, 'release.json.p7s');
    const previousBytes = await fs.readFile(previousSignature);
    await fs.unlink(previousSignature);
    try {
      await assert.rejects(cli('rollback', 'hub'), /publisher verification/);
    } finally {
      await fs.writeFile(previousSignature, previousBytes);
    }

    const { id: backup } = await cli('backup-portable', 'hub');
    const backupFolder = join(data, 'backups', backup);
    assert.deepEqual((await cli('restore-portable', 'hub', backup)).restored, ['hub']);
    await fs.unlink(join(backupFolder, 'releases', 'hub', 'release.json.p7s'));
    const backupManifest = JSON.parse(await fs.readFile(join(backupFolder, 'backup.json'), 'utf8'));
    await seal(backupFolder, backupManifest, 'backup.json');
    await assert.rejects(cli('restore-portable', 'hub', backup), /publisher verification/);

    const policy = join(data, 'release-publisher.sha256');
    await fs.unlink(policy);
    try {
      await assert.rejects(cli('update', 'hub', unsigned), /publisher verification/);
    } finally {
      await fs.writeFile(policy, signer.pin);
    }
  },
);

test('Windows release lifecycle in an isolated installation', { timeout: 1200000 }, async t => {
  await t.test('resolve TCP and UDP port owners for IPv4 and IPv6 with Windows IP Helper', async () => {
    await verifyWindowsPortOwners(await artifact('platform'));
  });
  let shutdown;
  const workspace = await testWorkspace(t, 'lifecycle', () => shutdown?.());
  const data = join(workspace, 'data');
  const install = join(workspace, 'install');
  const legacy = join(workspace, 'legacy');
  const env = {
    ...process.env,
    HOMEHUB_DATA: data,
    HOMEHUB_INSTALL: install,
    HOMEHUB_TEST_LOCAL_ONLY: '1',
    HOMEHUB_LIGHTING_TEST_SCOPE: id(),
    LOCALAPPDATA: legacy,
    ProgramData: join(workspace, 'legacy-system'),
  };
  // Use the source registry as the expected contract, not the installed runtime's response.
  // Registration, default installation, Home cards and LAN exposure are distinct policies.
  const registry = JSON.parse(await fs.readFile(join(source, 'config', 'apps.json'), 'utf8'));
  const entries = Object.entries(registry.apps);
  const registered = entries.map(([name]) => name);
  const defaultInstalled = entries.filter(([, spec]) => spec.installDefault !== false).map(([name]) => name);
  const optional = registered.filter(name => !defaultInstalled.includes(name));
  const homeCards = entries.filter(([, spec]) => spec.home).map(([name]) => name);
  const gatewayApps = entries.filter(([, spec]) => spec.gateway === true).map(([name]) => name);
  const ports = await reserve([...registered, 'go2rtc', 'rtsp', 'webrtc']);
  const url = 'http://127.0.0.1:' + ports.hub;
  const cameraUrl = 'http://127.0.0.1:' + ports.camera;
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(join(data, 'homehub.json'), JSON.stringify({ ports }));

  const psArgs = (script, args, from) => [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    join(from, 'scripts', script + '.ps1'),
    ...args,
  ];
  const ps = (script, args = [], from = distribution) =>
    exec('powershell.exe', psArgs(script, args, from), { cwd: from, env, windowsHide: true });
  const platform = async () =>
    join(install, 'runtime', (await fs.readFile(join(install, 'platform.active'), 'utf8')).trim());
  const cli = async (command, ...args) => {
    const runtime = await platform();
    const { stdout } = await exec(
      join(runtime, 'node.exe'),
      ['--no-warnings', join(runtime, 'cli.mjs'), command, ...args],
      {
        cwd: workspace,
        env,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout);
  };
  const archiveCli = (runtime, passphrase, command, ...args) =>
    new Promise((resolve, reject) => {
      const child = spawn(join(runtime, 'node.exe'), ['--no-warnings', join(runtime, 'cli.mjs'), command, ...args], {
        cwd: workspace,
        env,
        windowsHide: true,
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', bytes => {
        stdout += bytes;
      });
      child.stderr.on('data', bytes => {
        stderr += bytes;
      });
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', code => {
        if (code) reject(new Error(command + ': ' + stderr.trim()));
        else {
          try {
            resolve(JSON.parse(stdout));
          } catch (error) {
            reject(error);
          }
        }
      });
      child.stdin.end(passphrase);
    });
  const status = async name => (await cli('status')).apps.find(app => app.id === name);
  const usesSwitcherExecutable = async expected => {
    const { processId } = await status('switcher');
    assert.ok(Number.isInteger(processId));
    const { stdout } = await exec(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-CimInstance Win32_Process -Filter 'ProcessId = " +
          processId +
          "').ExecutablePath -eq $env:HOMEHUB_EXPECTED_EXE",
      ],
      {
        env: { ...env, HOMEHUB_EXPECTED_EXE: expected },
        windowsHide: true,
      },
    );
    return stdout.trim() === 'True';
  };
  const state = async name => JSON.parse(await fs.readFile(join(data, 'state', name + '.json'), 'utf8'));
  const database = async (statement, write = false) => {
    const pointer = await state('switcher');
    const db = new DatabaseSync(join(data, 'apps', 'switcher', pointer.active.generation, 'switcher.sqlite3'), {
      timeout: 4000,
    });
    try {
      return write ? db.exec(statement) : db.prepare(statement).get()?.value;
    } finally {
      db.close();
    }
  };
  const variant = async (name, change) => {
    const base = await artifact(name);
    const { files, ...record } = await release(base, name);
    const folder = join(workspace, name + '-' + id());
    await fs.cp(base, folder, { recursive: true });
    if (change) await change(folder);
    record.buildId = id();
    await seal(folder, record);
    return { folder, buildId: record.buildId };
  };
  const waitFor = async (predicate, timeout = 40000) => {
    const limit = Date.now() + timeout;
    while (Date.now() < limit) {
      if (await predicate()) return;
      await delay(250);
    }
    assert.fail('Timed out waiting for expected component state');
  };
  shutdown = async () => {
    await cli('shutdown').catch(() => {});
    await cli('wait-exit').catch(() => {});
  };

  let installed = false;
  await t.test('update all reports components absent from a partial installation', async () => {
    await ps('Install', ['hub', '-PackagesOnly']);
    const { stdout } = await ps('Update', ['all', '-PackagesOnly']);
    const summary = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.deepEqual(
      summary.components.map(({ id, result }) => [id, result]),
      [['platform', 'unchanged'], ...registered.map(name => [name, name === 'hub' ? 'unchanged' : 'notInstalled'])],
    );
    const apps = (await cli('status')).apps;
    assert.deepEqual(
      apps.map(app => [app.id, app.status]),
      registered.map(name => [name, name === 'hub' ? 'ready' : 'missing']),
    );
    assert.deepEqual(
      apps.filter(app => app.active).map(app => app.id),
      ['hub'],
    );
  });
  await t.test('install default components and identify all registered components', async test => {
    // The workspace is removed after the suite. Keep bounded, classified
    // process evidence in the test report for startup failures.
    const startupDiagnostics = async () => {
      const current = await cli('status').catch(() => null);
      const events = await cli('process-events').catch(() => []);
      test.diagnostic(
        JSON.stringify({
          apps: current?.apps.map(({ id, status, reason }) => ({ id, status, reason })),
          processEvents: events.filter(event => event.id === 'lighting').slice(-16),
        }),
      );
    };
    try {
      await ps('Install', ['all', '-PackagesOnly']);
    } catch (error) {
      const listeners = await platform()
        .then(windowsPortOwners)
        .catch(() => []);
      const configuredPorts = new Set(Object.values(ports));
      test.diagnostic(JSON.stringify({ ports, listeners: listeners.filter(row => configuredPorts.has(row.port)) }));
      await startupDiagnostics();
      throw error;
    }
    installed = true;
    const { apps } = await cli('status');
    if (apps.some(app => defaultInstalled.includes(app.id) && app.status !== 'ready')) await startupDiagnostics();
    assert.deepEqual(
      apps.map(app => [app.id, app.status]),
      registered.map(name => [name, defaultInstalled.includes(name) ? 'ready' : 'missing']),
    );
    assert.deepEqual(
      apps.filter(app => app.active).map(app => app.id),
      defaultInstalled,
    );
    // Check the packaged server and direct worker share the same test scope.
    // A test worker must not be able to reserve hardware while that server runs.
    const { openLightingWorker } = await import(pathToFileURL(join(await platform(), 'cluster', 'lighting-wire.mts')));
    const lightingEntry = join(await artifact('lighting'), registry.apps.lighting.entry);
    await assert.rejects(async () => {
      const unexpected = await openLightingWorker(lightingEntry, AbortSignal.timeout(15000), env);
      await unexpected.close();
    }, /Lighting worker was unavailable/);
    for (const name of optional) {
      const app = apps.find(app => app.id === name);
      assert.equal(app.active, null, name);
      assert.equal(app.desired, null, name);
      assert.equal(app.processId, null, name);
      await assert.rejects(fs.access(join(data, 'state', name + '.json')), { code: 'ENOENT' });
    }
    assert.equal(apps.find(app => app.id === 'camera').dependency.ready, true);
    const redirect = await fetch(url + '/cameras/recordings?age=2', { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), cameraUrl + '/cameras/recordings/?age=2');
    const endpoints = await fetch(url + '/api/v1/system/apps').then(response => response.json());
    assert.equal(endpoints.apiVersion, 1);
    assert.deepEqual(
      endpoints.apps,
      entries.map(([name, spec]) => ({
        id: name,
        label: spec.label,
        url: 'http://127.0.0.1:' + ports[name] + spec.page,
      })),
    );
    const rejected = await fetch(url + '/api/v1/system/apps/camera/stop', {
      method: 'POST',
      headers: { Origin: 'https://example.invalid', 'X-HomeHub-Client': 'management' },
    });
    assert.equal(rejected.status, 403);
  });
  if (!installed) return;

  await t.test('the packaged React Hub home shares navigation and status with the management page', async () => {
    const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(url);
      await page.getByRole('heading', { name: 'מצלמות' }).waitFor();
      assert.deepEqual(
        await page.locator('.app-card').evaluateAll(cards => cards.map(card => card.dataset.app)),
        homeCards,
      );
      for (const name of homeCards.filter(name => optional.includes(name))) {
        await page.locator(`.app-card[data-app="${name}"] .home-status`).getByText('טרם הותקן').waitFor();
      }
      await page.locator('.app-camera .home-status').getByText('פעיל').waitFor();
      assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
      await assertNoHorizontalOverflow(page);
      // An explicit light choice (Home opens light by default) is handed to the other applications.
      await page.getByRole('button', { name: 'מעבר למצב כהה' }).click();
      await page.getByRole('button', { name: 'מעבר למצב בהיר' }).click();
      await page.getByRole('link', { name: 'ניהול מערכת' }).click();
      await page.locator('#services [data-app="camera"]').waitFor();
      assert.deepEqual(
        await page.locator('#services [data-app]').evaluateAll(rows => rows.map(row => row.dataset.app)),
        registered,
      );
      for (const name of optional) {
        await page.locator(`#services [data-app="${name}"][data-state="missing"]`).waitFor();
      }
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
      await assertNoHorizontalOverflow(page);
      let invalid = true;
      await page.route('**/api/v1/system/status', route =>
        invalid
          ? route.fulfill({ json: { apiVersion: 1, apps: [{ id: 'camera', status: 'ready' }] } })
          : route.continue(),
      );
      await page.locator('#services [data-app="camera"][data-state="stale"]').waitFor();
      assert.equal(
        await page.locator('#services [data-app="camera"]').getByRole('button', { name: 'הפעל מחדש' }).isDisabled(),
        true,
      );
      invalid = false;
      await page.locator('#services [data-app="camera"][data-state="ready"]').waitFor();

      let posts = 0;
      let operationId;
      let disconnected = true;
      await page.route('**/api/v1/system/backups', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        posts++;
        const response = await route.fetch();
        operationId = (await response.json()).id;
        // The server accepted the request, but the browser never received the response.
        await route.abort();
      });
      await page.route(/\/api\/v1\/system\/operations\/[a-f0-9]{32}$/, route =>
        disconnected && operationId ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.continue(),
      );
      await page.getByRole('button', { name: 'גבה את המערכת' }).click();
      await page.locator('#feedback').getByText('המעקב מנותק', { exact: false }).waitFor();
      assert.match(operationId, /^ff[a-f0-9]{30}$/);
      await page.reload();
      await page.locator('#feedback').getByText(operationId.slice(0, 8), { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'גבה את המערכת' }).isDisabled(), true);
      disconnected = false;
      await page.locator('#feedback').getByText('הגיבוי נשמר', { exact: false }).waitFor();
      assert.equal(posts, 1);

      const initial = await fetch(url + '/api/v1/system/status').then(result => result.json());
      let shadowState = 'synced';
      await page.unroute('**/api/v1/system/status');
      await page.route('**/api/v1/system/status', route =>
        route.fulfill({
          json: {
            ...initial,
            cluster: {
              mode: 'shadow',
              state: shadowState,
              name: 'מחשב בדיקה',
              lastSync: new Date().toISOString(),
              writeReady: false,
            },
          },
        }),
      );
      await page.route('**/api/v1/system/cluster/configuration', route =>
        route.fulfill({
          json: {
            apiVersion: 1,
            data: {
              revisions: { catalog: 1, climate: 1, lighting: 0 },
              devices: [{ id: crypto.randomUUID(), adapter: 'climate', name: 'מזגן בדיקה', room: 'סלון בדיקה' }],
              climate: [{ id: crypto.randomUUID(), kind: 'group', name: 'קבוצת בדיקה', enabled: null }],
              lighting: [],
            },
          },
        }),
      );
      await page.getByText('מכשירים מסונכרנים (1)').click();
      await page.getByText('מזגן בדיקה', { exact: true }).waitFor();
      await assertNoHorizontalOverflow(page);
      shadowState = 'denied';
      await page.getByText('למחשב אין הרשאה לבית.').waitFor();
      assert.equal(await page.getByText('מזגן בדיקה', { exact: true }).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });

  await t.test('use the configured Hub port and correlate operator errors on the local API', async () => {
    for (const name of ['dreame', 'climate', 'lighting', 'switcher']) {
      const redirect = await fetch('http://127.0.0.1:' + ports[name] + '/home', { redirect: 'manual' });
      assert.equal(redirect.status, 302, name);
      assert.equal(redirect.headers.get('location'), url + '/', name);
    }
    const failed = await fetch(url + '/api/v1/system/backups/' + id() + '/switcher/restore', {
      method: 'POST',
      headers: { Origin: url, 'X-HomeHub-Client': 'management' },
    });
    assert.equal(failed.status, 409);
    const issue = await failed.json();
    assert.match(issue.errorId, /^[a-f0-9]{32}$/);
    assert.equal(issue.errorCode, 'rejected');
    assert.ok((await cli('faults')).some(fault => fault.id === issue.errorId && fault.component === 'switcher'));
  });

  await t.test('open all Gateway-enabled packaged applications through one authenticated HTTPS origin', async () => {
    assert.equal((await cli('lan-status')).listening, false);
    const account = await cli('lan-account', 'set', 'local-operator-test', 'view', 'camera');
    assert.match(account.accessKey, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(await cli('lan-account', 'list'), [{ name: account.name, role: 'view', apps: ['camera'] }]);
    assert.deepEqual(await cli('lan-account', 'grant', account.name, 'aircare'), {
      name: account.name,
      role: 'view',
      apps: ['camera', 'aircare'],
    });
    assert.deepEqual(await cli('lan-account', 'revoke', account.name), { revoked: account.name });
    const tls = join(workspace, 'test-lan');
    await testCertificate(tls);
    const running = await platform();
    const { gatewayAccess } = await import(pathToFileURL(join(running, 'gateway-access.mts')));
    const { listenGateway } = await import(pathToFileURL(join(running, 'gateway.mts')));
    const { lanPage } = await import(pathToFileURL(join(running, 'gateway-policy.mts')));
    const access = await gatewayAccess(tls);
    const credentials = await access.update('set', 'test-view', 'view', 'all');
    const settings = {
      address: '127.0.0.1',
      hostname: 'localhost',
      port: 0,
      origin: '',
      homeOrigin: url,
      accepts: address => address === '127.0.0.1',
    };
    const gateway = await listenGateway(settings, tls, access, {
      target: name => (optional.includes(name) ? null : 'http://127.0.0.1:' + ports[name]),
      status: async names =>
        names.map(name => ({
          id: name,
          label: name,
          status: optional.includes(name) ? 'missing' : 'ready',
          available: !optional.includes(name),
          url: lanPage(name),
        })),
    });
    settings.origin = 'https://localhost:' + gateway.address().port;
    let browser;
    try {
      const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_PATH));
      browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, headless: true });
      const page = await browser.newPage({ ignoreHTTPSErrors: true });
      await page.goto(settings.origin);
      assert.equal(await page.locator('#apps .app-card').count(), 0);
      const favicon = await page.request.get(settings.origin + '/favicon.svg');
      assert.match(favicon.headers()['content-type'], /^image\/svg\+xml\b/);
      const loginGeometry = await recordDisplay(page, 'portal-login', 'header');
      await page.locator('#account').fill(credentials.name);
      await page.locator('#key').fill(credentials.accessKey);
      await page.locator('#login button').click();
      await page.locator('#apps a.app-card').first().waitFor();
      await page.reload();
      await page.locator('#apps a.app-card').first().waitFor();
      assert.equal(await page.locator('#login').isVisible(), false);
      assert.equal(await page.locator('#apps .app-card').count(), gatewayApps.length);
      await page.locator('#home-shortcuts .home-shortcut-heading').waitFor();
      assert.equal(await page.locator('a[href="/manage/"]').count(), 0);
      const bundle = await page.request.get(settings.origin + '/assets/gateway-home.js');
      assert.equal(bundle.status(), 200);
      assert.match(bundle.headers()['content-type'], /^text\/javascript/);
      const nativeRead = page.waitForResponse(
        response => response.url() === settings.origin + '/apps/climate/api/overview' && response.ok(),
      );
      await page.evaluate(() => {
        localStorage.setItem(
          'homehub.gateway.shortcuts.v1.climate',
          encodeURIComponent(JSON.stringify(['test-shortcut'])),
        );
        window.dispatchEvent(new Event('homehub:shortcuts-changed'));
      });
      const shortcut = page.locator('#home-shortcuts .home-shortcut[data-app="climate"]');
      await shortcut.waitFor();
      await nativeRead;
      await shortcut.getByText('המכשיר אינו זמין', { exact: true }).waitFor();
      assert.equal(await shortcut.locator('iframe').count(), 0);
      assert.equal(await shortcut.locator('.native-shortcut-actions').count(), 0);
      await page.evaluate(() => {
        localStorage.removeItem('homehub.gateway.shortcuts.v1.climate');
        window.dispatchEvent(new Event('homehub:shortcuts-changed'));
      });
      await shortcut.waitFor({ state: 'detached' });
      if (!optional.includes('camera')) {
        const cameraId = '1'.repeat(24);
        const catalog = url => url.href === settings.origin + '/apps/camera/api/cameras?homeShortcut=' + cameraId;
        await page.route(catalog, route =>
          route.fulfill({
            json: {
              inventoryAvailable: true,
              cameras: [
                {
                  id: cameraId,
                  layoutId: cameraId,
                  name: 'Mounted camera fixture',
                  features: { direct: true, move: true, liveQuality: true },
                },
              ],
            },
          }),
        );
        // Observe the browser opening WSS through the packaged portal without contacting a camera.
        const opened = Promise.withResolvers();
        await page.routeWebSocket('**/apps/camera/stream?*', socket => opened.resolve(new URL(socket.url())));
        await page.evaluate(id => {
          localStorage.setItem('homehub.gateway.shortcuts.v1.camera', encodeURIComponent(JSON.stringify([id])));
          window.dispatchEvent(new Event('homehub:shortcuts-changed'));
        }, cameraId);
        const camera = page.locator('#home-shortcuts .home-shortcut[data-app="camera"]');
        await camera.getByRole('heading', { name: 'Mounted camera fixture' }).waitFor();
        assert.equal(await camera.locator('iframe').count(), 0);
        assert.equal(await camera.getByRole('group', { name: 'כיוון המצלמה' }).count(), 0);
        assert.equal(await camera.getByRole('combobox', { name: 'איכות וידאו' }).count(), 0);
        await camera.getByRole('button', { name: 'נגן', exact: true }).click();
        const stream = await Promise.race([
          opened.promise,
          new Promise((_, reject) => {
            const deadline = setTimeout(() => reject(new Error('Mounted Camera shortcut did not initiate WSS')), 8000);
            void opened.promise.then(() => clearTimeout(deadline));
          }),
        ]);
        assert.equal(stream.protocol, 'wss:');
        assert.equal(stream.searchParams.get('id'), cameraId);
        assert.equal(stream.searchParams.get('engine'), 'xiaomi');
        await camera.getByRole('button', { name: 'השהה', exact: true }).click();
        await camera.locator('video').waitFor({ state: 'detached' });
        await page.unroute(catalog);
        await page.evaluate(() => {
          localStorage.removeItem('homehub.gateway.shortcuts.v1.camera');
          window.dispatchEvent(new Event('homehub:shortcuts-changed'));
        });
        await camera.waitFor({ state: 'detached' });
      }
      const authorizedGeometry = await recordDisplay(page, 'portal-view', 'header');
      assert.deepEqual(authorizedGeometry.rect, loginGeometry.rect);
      assert.deepEqual(
        await page.locator('#apps a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
        gatewayApps.map(name => (optional.includes(name) ? null : lanPage(name))),
      );
      for (const name of gatewayApps.filter(name => optional.includes(name))) {
        assert.equal(await page.locator(`#apps .app-card[data-app="${name}"]`).getAttribute('aria-disabled'), 'true');
        assert.equal(
          (await page.request.get(settings.origin + lanPage(name), { failOnStatusCode: false })).status(),
          503,
        );
      }
      for (const [name, spec] of entries.filter(([name, spec]) => name !== 'hub' && spec.gateway !== true)) {
        const denied = await page.request.get(settings.origin + '/apps/' + name + spec.page, {
          failOnStatusCode: false,
        });
        assert.equal(denied.status(), 403, name);
      }
      const endpoints = {
        camera: '/api/cameras',
        dreame: '/api/v1/session',
        climate: '/api/overview',
        lighting: '/api/lighting/overview',
        switcher: '/api/events',
        aircare: '/api/devices',
      };
      // A new LAN application needs a real application-specific browser probe as well.
      assert.deepEqual(Object.keys(endpoints).sort(), [...gatewayApps].sort());
      for (const [name, endpoint] of Object.entries(endpoints)) {
        // Optional AirCare is exercised with its real fixture in its own browser suite.
        if (optional.includes(name)) continue;
        const seen = page.waitForResponse(
          response => response.url() === settings.origin + '/apps/' + name + endpoint && response.ok(),
          { timeout: 15000 },
        );
        await Promise.all([seen, page.goto(settings.origin + lanPage(name), { waitUntil: 'domcontentloaded' })]).catch(
          error => {
            throw new Error('LAN application did not load: ' + name + ' ' + endpoint, { cause: error });
          },
        );
        assert.equal(new URL(page.url()).origin, settings.origin);
        const mountedCss = await page.request.get(settings.origin + '/apps/' + name + '/assets/presentation.css');
        assert.match(mountedCss.headers()['content-type'], /^text\/css\b/, name);
        const layout = await recordDisplay(page, 'portal-' + name, 'main, .sidebar');
        assert.ok(layout.rect.width > 0, name);
        if (name === 'camera') {
          const toggle = page.getByRole('button', { name: 'מעבר למצב כהה' });
          await toggle.click();
          await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
          await page.getByRole('link', { name: 'הקלטות', exact: true }).click();
          await page.getByRole('heading', { name: 'הקלטות מצלמות' }).waitFor();
          await page.getByRole('button', { name: 'מעבר למצב בהיר' }).waitFor();
          await page.getByRole('link', { name: 'מצלמות', exact: true }).click();
          await page.getByRole('button', { name: 'נגן הכול' }).waitFor({ state: 'visible' });
        } else {
          const homeLink = page.locator('a.home-link, a.home').first();
          await homeLink.waitFor();
          assert.equal(await homeLink.getAttribute('href'), '/', name);
        }
      }
      const blocked = await page.evaluate(
        async () =>
          (
            await fetch('/apps/switcher/api/devices/test/power', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            })
          ).status,
      );
      assert.equal(blocked, 403);
      await access.update('revoke', credentials.name);
      const revoked = await page.request.get(settings.origin + '/api/v1/status', { failOnStatusCode: false });
      assert.equal(revoked.status(), 401);
    } finally {
      await browser?.close();
      access.shutdown();
      gateway.closeAllConnections();
      gateway.close();
    }
  });

  await t.test('queue a backup over HTTP and retrieve its durable result independently', async () => {
    const accepted = await fetch(url + '/api/v1/system/backups', {
      method: 'POST',
      headers: { Origin: url, 'X-HomeHub-Client': 'management', Prefer: 'respond-async' },
    });
    assert.equal(accepted.status, 202);
    const job = await accepted.json();
    assert.equal(accepted.headers.get('location'), '/api/v1/system/operations/' + job.id);
    await waitFor(async () => !['queued', 'running'].includes((await cli('operations', job.id)).status));
    const finished = await fetch(url + accepted.headers.get('location')).then(response => response.json());
    assert.equal(finished.status, 'completed', JSON.stringify(finished));
    assert.deepEqual(finished.result.apps, defaultInstalled);
    const backup = (await cli('backups')).find(item => item.id === finished.result.id);
    assert.ok(backup, 'Completed backup must be independently listed');
    assert.deepEqual(backup.apps, defaultInstalled);
    const support = await fetch(url + '/api/v1/system/support').then(response => response.json());
    assert.deepEqual(
      support.apps.map(app => app.id),
      registered,
    );
    assert.ok(support.processes.some(process => process.id === 'camera' && process.kind === 'start'));
    assert.equal(JSON.stringify(support).includes(workspace), false);
    // One ID leads from the request in the Hub to the work that Platform did for it.
    const request = accepted.headers.get('x-homehub-request');
    let trace;
    await waitFor(async () => (trace = await cli('trace', request)).some(entry => entry.code === 'completed'));
    const run = job.id.replaceAll('-', '');
    assert.deepEqual(
      trace.map(({ component, action, code }) => [component, action, code]).sort(),
      [
        ['hub', 'POST /api/v1/system/backups', 'http202'],
        ['hub', 'operation', 'queued'],
        ['platform', 'backup', 'completed'],
        ['platform', 'backup', 'started'],
      ].sort(),
    );
    assert.deepEqual([...new Set(trace.flatMap(entry => entry.run ?? []))], [run]);
    assert.deepEqual(await cli('trace', job.id), trace);
    assert.ok(
      support.activity.some(
        entry => entry.component === 'camera' && entry.action === 'process' && entry.code === 'start',
      ),
    );
  });

  await t.test('copy existing browser preferences across camera origins', async () => {
    const playwright = process.env.PLAYWRIGHT_PATH;
    assert.ok(playwright, 'PLAYWRIGHT_PATH must point to the Playwright ESM entry');
    const { chromium } = await import(pathToFileURL(playwright));
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 840 } });
      await page.goto(url + '/');
      await page.evaluate(() => {
        localStorage.setItem('camera-hub.theme', 'light');
        localStorage.setItem('camera-hub.layout.v1', '{"columns":"3"}');
      });
      await page.goto(url + '/manage/');
      await page.locator('article[data-app=camera][data-state=ready]').waitFor();
      await assertNoHorizontalOverflow(page);
      await page.goto(url + '/');
      const cameraLink = page.locator('#home-apps [data-app="camera"]');
      await page.waitForFunction(
        () => document.querySelector('#home-apps [data-app="camera"]').hash === '#homehub-theme=light',
      );
      const held = Promise.withResolvers();
      const module = /\/assets\/(cameras|camera-shell)\.js$/;
      await page.route(module, async route => {
        await held.promise;
        await route.continue().catch(() => {});
      });
      try {
        await cameraLink.click({ noWaitAfter: true });
        await page.waitForURL(cameraUrl + '/cameras/', { waitUntil: 'commit' });
        await page.locator('#camera-grid').waitFor({ state: 'attached' });
        const first = await recordDisplay(page, 'local-camera-early', '.sitebar');
        assert.equal(first.theme, 'light');
        assert.equal(first.root, 'rgb(245, 243, 238)');
      } finally {
        held.resolve();
      }
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await page.waitForFunction(() => localStorage.getItem('camera-hub.layout.v1') === '{"columns":"3"}');
    } finally {
      await browser.close();
    }
  });

  await t.test('check the GUI launcher against the running installation', async () => {
    const { stdout, stderr } = await exec(join(install, 'HomeHub.exe'), ['--check'], {
      cwd: workspace,
      env,
      windowsHide: true,
    });
    assert.equal(stdout, '');
    assert.equal(stderr, '');
    // The Platform launcher behind the entry program names what the shortcut would open.
    const runtime = await platform();
    const checked = await exec(join(runtime, 'HomeHub.exe'), ['--check'], { cwd: runtime, env, windowsHide: true });
    assert.equal(checked.stderr, '');
    assert.ok([url + '/', 'https://home.bargig-furniture.com/'].includes(checked.stdout));
  });

  await t.test('the default site is checked without a gateway, and its pin is kept per computer', async () => {
    const site = 'https://home.bargig-furniture.com/';
    const home = {
      hub: 'ready',
      pin: 'auto',
      target: 'site',
      url: site,
      local: url + '/',
      site,
      check: true,
      reason: 'sitePreferred',
    };
    assert.deepEqual(await cli('open-target'), home);
    await ps('Manage', ['open-target', 'site']);
    assert.deepEqual(await state('open-target'), { pin: 'site' });
    assert.deepEqual(await cli('open-target'), { ...home, pin: 'site', check: false, reason: 'pinnedSite' });
    await assert.rejects(
      ps('Manage', ['open-target', 'remote']),
      /Use open-target, or open-target local, site or auto/,
    );
    await assert.rejects(cli('open-target-pin', 'Site'), /Use open-target local, site or auto/);
    assert.deepEqual(JSON.parse((await ps('Manage', ['open-target', 'auto'])).stdout), home);
    await assert.rejects(fs.access(join(data, 'state', 'open-target.json')), { code: 'ENOENT' });
  });

  await t.test('recover a crash without restarting other services', async () => {
    const camera = await status('camera');
    const hub = await status('hub');
    process.kill(camera.processId);
    assert.equal((await fetch(url + '/')).status, 200);
    await waitFor(async () => {
      const next = await status('camera');
      return next.status === 'ready' && next.processId !== camera.processId;
    });
    assert.equal((await status('hub')).processId, hub.processId);
  });

  await t.test('preserve an intentional stop and leave a foreign listener alone', async () => {
    await cli('stop', 'camera');
    const other = createServer();
    await new Promise((resolve, reject) => {
      other.once('error', reject);
      other.listen(ports.camera, '127.0.0.1', resolve);
    });
    try {
      assert.equal((await status('camera')).status, 'conflict');
      assert.equal(
        (await cli('doctor')).components.find(item => item.id === 'camera').listeners[0].processId,
        process.pid,
      );
      await assert.rejects(cli('start', 'camera'), /Port conflict/);
      assert.equal(other.listening, true);
      await cli('stop', 'camera');
    } finally {
      await new Promise(resolve => other.close(resolve));
    }
    await cli('shutdown');
    await cli('wait-exit');
    await ps('Manage', ['status']);
    await waitFor(async () => (await status('hub')).status === 'ready');
    assert.equal((await status('camera')).status, 'stopped');
    assert.equal((await fetch(url + '/manage/')).status, 200);
  });

  await t.test('update one component, snapshot SQLite with WAL, roll back and restore', async () => {
    await waitFor(async () => (await status('switcher')).status === 'ready');
    const old = await status('switcher');
    const hub = await status('hub');
    const stableExecutable = join(install, 'tools', 'switcher', 'current', 'SwitcherLocal.exe');
    assert.equal(await usesSwitcherExecutable(stableExecutable), true);
    assert.equal(
      await fetch('http://127.0.0.1:' + ports.switcher + '/health')
        .then(response => response.json())
        .then(health => health.discovery),
      'disabled',
    );
    const fixture = 'CREATE TABLE IF NOT EXISTS homehub_acceptance (value TEXT); ';
    await database(fixture + "INSERT INTO homehub_acceptance VALUES ('before-update');", true);
    const candidate = await variant('switcher');
    await cli('update', 'switcher', candidate.folder);
    assert.equal((await status('switcher')).active.buildId, candidate.buildId);
    assert.equal(await usesSwitcherExecutable(stableExecutable), true);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'before-update');
    await database("UPDATE homehub_acceptance SET value='after-update';", true);
    const { id: backup } = await cli('backup', 'all');
    await cli('rollback', 'switcher');
    assert.equal((await status('switcher')).active.buildId, old.active.buildId);
    assert.equal(await usesSwitcherExecutable(stableExecutable), true);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'before-update');
    await cli('restore', 'switcher', backup);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'after-update');
    const beforeCodeOnly = await status('switcher');
    await cli('rollback', 'switcher', 'code-only');
    assert.equal((await status('switcher')).active.buildId, beforeCodeOnly.previous.buildId);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'after-update');
    assert.equal(await usesSwitcherExecutable(stableExecutable), true);
    assert.equal((await status('hub')).processId, hub.processId);
    assert.ok((await cli('backups')).some(item => item.id === backup));
  });

  await t.test('device transfer applies to the installed release and keeps imported components stopped', async () => {
    await waitFor(async () => (await status('switcher')).status === 'ready');
    await database(
      "CREATE TABLE IF NOT EXISTS transfer_fixture (value TEXT); DELETE FROM transfer_fixture; INSERT INTO transfer_fixture VALUES ('source');",
      true,
    );
    const snapshot = await cli('transfer-create', 'switcher');
    assert.equal(snapshot.transfer, true);
    assert.deepEqual(snapshot.apps, ['switcher']);
    assert.equal((await status('switcher')).status, 'ready');
    const external = join(workspace, 'device-transfer-fixture');
    await fs.mkdir(external);
    const password = Buffer.from(crypto.randomUUID());
    try {
      const archive = await archiveCli(await platform(), password, 'backup-export', snapshot.id, external);
      assert.equal(archive.transfer, true);
      await fs.rm(join(data, 'backups', snapshot.id), { recursive: true });
      const imported = await archiveCli(await platform(), password, 'transfer-import', join(external, archive.file));
      assert.equal(imported.transfer, true);
      assert.deepEqual(imported.apps, ['switcher']);
      const candidate = await variant('switcher');
      await cli('update', 'switcher', candidate.folder);
      await database("UPDATE transfer_fixture SET value='destination';", true);
      const before = await state('switcher');
      await assert.rejects(cli('restore', 'switcher', imported.id), /integrity/);
      await assert.rejects(cli('transfer-apply', 'switcher', imported.id), /replace/);
      assert.deepEqual(await state('switcher'), before);
      const applied = await cli('transfer-apply', 'switcher', imported.id, 'replace');
      assert.deepEqual(applied.stopped, ['switcher']);
      assert.match(applied.safetyBackupId, /^[a-f0-9]{32}$/);
      const after = await state('switcher');
      assert.equal(after.active.buildId, candidate.buildId);
      assert.equal(after.desired, 'stopped');
      assert.equal((await status('switcher')).status, 'stopped');
      assert.equal(await database('SELECT value FROM transfer_fixture'), 'source');
    } finally {
      password.fill(0);
      await cli('start', 'switcher');
      await waitFor(async () => (await status('switcher')).status === 'ready');
    }
  });

  await t.test('an external backup holder excludes concurrent supervisor backup operations', async () => {
    const executable = join(await platform(), 'HomeHub-Job.exe');
    const holder = spawn(executable, ['--backup-lock'], { env, windowsHide: true });
    const closed = once(holder, 'close');
    try {
      const message = await Promise.race([
        once(holder.stdout, 'data').then(([output]) => output.toString().trim()),
        closed.then(([code]) => {
          throw new Error('The backup lock fixture exited with ' + code);
        }),
      ]);
      assert.equal(message, 'ready');
      await assert.rejects(cli('backup', 'hub'), /Another backup operation is in progress/);
    } finally {
      holder.stdin.end();
      await closed;
    }
    assert.ok((await cli('backup', 'hub')).id);
  });

  await t.test('backup rejects a missing active SQLite file without publishing a new backup', async () => {
    await cli('stop', 'switcher');
    const { active } = await state('switcher');
    const sqlite = join(data, 'apps', 'switcher', active.generation, 'switcher.sqlite3');
    const saved = sqlite + '.fixture';
    await fs.rename(sqlite, saved);
    try {
      const before = await cli('backups');
      await assert.rejects(cli('backup', 'switcher'), /required component database/);
      assert.deepEqual(await cli('backups'), before);
    } finally {
      await fs.rename(saved, sqlite);
      await cli('start', 'switcher');
    }
  });

  await t.test(
    'disaster restore accepts valid backup data while retaining the corrupt or missing active generation',
    async () => {
      const { id: backupId } = await cli('backup', 'switcher');
      await cli('stop', 'switcher');
      const first = (await state('switcher')).active;
      const sqlite = active => join(data, 'apps', 'switcher', active.generation, 'switcher.sqlite3');
      const invalid = Buffer.from('corrupt existing database fixture');
      await fs.writeFile(sqlite(first), invalid);
      await assert.rejects(cli('restore', 'switcher', backupId));
      await assert.rejects(cli('restore-disaster', 'switcher', backupId), /preserve-original/);
      const replaced = await cli('restore-disaster', 'switcher', backupId, 'preserve-original');
      assert.deepEqual(replaced.restored, ['switcher']);
      assert.equal(replaced.safetyBackupId, null);
      assert.deepEqual(await fs.readFile(sqlite(first)), invalid);
      const second = (await state('switcher')).active;
      assert.notEqual(second.generation, first.generation);
      await fs.unlink(sqlite(second));
      await assert.rejects(cli('restore', 'switcher', backupId), /required component database/);
      const repaired = await cli('restore-disaster', 'switcher', backupId, 'preserve-original');
      const preserved = await cli('recovery-copies');
      assert.equal(
        preserved.find(item => item.id === replaced.recoveryCopyId).components[0].generation,
        first.generation,
      );
      assert.equal(
        preserved.find(item => item.id === repaired.recoveryCopyId).components[0].generation,
        second.generation,
      );
      await assert.rejects(fs.access(sqlite(second)), { code: 'ENOENT' });
      await cli('start', 'switcher');
      assert.equal((await status('switcher')).status, 'ready');
    },
  );

  await t.test('Switcher resumes an interrupted verified directory replacement on its fixed path', async () => {
    await cli('stop', 'switcher');
    const location = join(install, 'tools', 'switcher', 'current');
    await fs.rename(location, location + '.replace-old');
    await fs.cp(location + '.replace-old', location + '.replace-new', { recursive: true });
    await cli('start', 'switcher');
    assert.equal(await usesSwitcherExecutable(join(location, 'SwitcherLocal.exe')), true);
    await assert.rejects(fs.access(location + '.replace-old'), { code: 'ENOENT' });
    await assert.rejects(fs.access(location + '.replace-new'), { code: 'ENOENT' });
  });

  await t.test('restore restores each original state if a later component fails', async () => {
    const names = ['hub', 'switcher'];
    const original = await Promise.all(names.map(state));
    const { id: sourceBackup } = await cli('backup', 'all');
    const idValue = id();
    const fixture = join(data, 'backups', idValue);
    await fs.cp(join(data, 'backups', sourceBackup), fixture, { recursive: true });
    const { files, ...manifest } = JSON.parse(await fs.readFile(join(fixture, 'backup.json'), 'utf8'));
    await fs.writeFile(join(fixture, 'switcher', 'switcher.sqlite3'), 'invalid sqlite fixture');
    await seal(
      fixture,
      { ...manifest, id: idValue, apps: names.map(name => manifest.apps.find(app => app.id === name)) },
      'backup.json',
    );
    await assert.rejects(cli('restore', 'all', idValue), /Activation failed/);
    assert.deepEqual(await Promise.all(names.map(state)), original);
    assert.equal((await status('hub')).status, 'ready');
    await assert.rejects(fs.access(join(data, 'state', 'system-restore.json')), { code: 'ENOENT' });
  });

  await t.test('preserve Dreame shortcuts when updating a stopped component, with backup and recovery', async () => {
    await cli('stop', 'dreame');
    const prior = await state('dreame');
    const source = join(data, 'apps', 'dreame', prior.active.generation);
    const name = 'c3e66cca-71ac-4de7-be93-1e54ec48b1d7/42.json';
    const bytes = '[{"name":"Test shortcut"}]';
    await fs.mkdir(join(source, 'room-shortcuts', name, '..'), { recursive: true });
    await fs.writeFile(join(source, 'room-shortcuts', name), bytes);
    await fs.writeFile(join(source, 'session.dpapi'), 'historical credential fixture');
    const candidate = await variant('dreame');
    await cli('update', 'dreame', candidate.folder);
    const current = await state('dreame');
    const active = join(data, 'apps', 'dreame', current.active.generation, 'room-shortcuts', name);
    assert.equal(current.desired, 'stopped');
    assert.equal(await fs.readFile(active, 'utf8'), bytes);
    const point = await cli('backup', 'dreame');
    const backupFolder = join(data, 'backups', point.id);
    assert.equal(await fs.readFile(join(backupFolder, 'dreame', 'room-shortcuts', name), 'utf8'), bytes);
    await assert.rejects(fs.access(join(backupFolder, 'dreame', 'session.dpapi')), { code: 'ENOENT' });
    await fs.unlink(active);
    assert.equal((await cli('dreame-shortcuts')).find(item => item.id === prior.active.generation).files, 1);
    assert.deepEqual(await cli('dreame-shortcuts', prior.active.generation), { recovered: 1 });
    const restored = await state('dreame');
    assert.equal(
      await fs.readFile(join(data, 'apps', 'dreame', restored.active.generation, 'room-shortcuts', name), 'utf8'),
      bytes,
    );

    const currentData = join(data, 'apps', 'dreame', restored.active.generation);
    assert.equal(await fs.readFile(join(currentData, 'session.dpapi'), 'utf8'), 'historical credential fixture');
    await fs.unlink(join(currentData, 'session.dpapi'));
    await fs.writeFile(join(currentData, 'session.dpapi.revoked'), '');
    await cli('rollback', 'dreame');
    const rolledBack = join(data, 'apps', 'dreame', (await state('dreame')).active.generation);
    await assert.rejects(fs.access(join(rolledBack, 'session.dpapi')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(join(rolledBack, 'session.dpapi.revoked'), 'utf8'), '');

    // Model a backup created before the exclusion policy.
    await fs.writeFile(join(backupFolder, 'dreame', 'session.dpapi'), 'old backup credential fixture');
    const { files, ...backupManifest } = JSON.parse(await fs.readFile(join(backupFolder, 'backup.json'), 'utf8'));
    await seal(backupFolder, backupManifest, 'backup.json');
    assert.deepEqual((await cli('restore', 'dreame', point.id)).reauthenticate, ['dreame']);
    const fromBackup = join(data, 'apps', 'dreame', (await state('dreame')).active.generation);
    await assert.rejects(fs.access(join(fromBackup, 'session.dpapi')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(join(fromBackup, 'session.dpapi.revoked'), 'utf8'), '');
    assert.equal(await fs.readFile(join(fromBackup, 'room-shortcuts', name), 'utf8'), bytes);
    await cli('start', 'dreame');
  });

  await t.test('recover an unresponsive process and leave a responsive degraded process running', async () => {
    const control = join(workspace, 'test-health.json');
    const candidate = await variant('hub', async folder => {
      const file = join(folder, 'server.mts');
      const source = await fs.readFile(file, 'utf8');
      const anchor = "if (get && path === '/health') {";
      assert.ok(source.includes(anchor));
      await fs.writeFile(
        file,
        source.replace(
          anchor,
          anchor +
            String.raw`
        const { pid, mode } = await readFile(${JSON.stringify(control)}, 'utf8').then(JSON.parse).catch(() => ({}));
        if (pid === process.pid && mode === 'hang') return;
        if (pid === process.pid && mode === 'unready') {
          return json(res, 503, { service: 'homehub', processId: process.pid, version: process.env.HOMEHUB_RELEASE_VERSION });
        }
      `,
        ),
      );
    });
    await cli('update', 'hub', candidate.folder);
    const hub = await status('hub');
    const switcher = await status('switcher');
    await fs.writeFile(control, JSON.stringify({ pid: hub.processId, mode: 'unready' }));
    await waitFor(async () => (await status('hub')).status === 'degraded');
    await delay(8500);
    assert.equal((await status('hub')).processId, hub.processId);
    assert.equal((await status('hub')).liveness, true);
    await fs.writeFile(control, JSON.stringify({ pid: hub.processId, mode: 'hang' }));
    await waitFor(async () => {
      const next = await status('hub');
      return next.status === 'ready' && next.processId !== hub.processId;
    });
    assert.equal((await status('switcher')).processId, switcher.processId);
  });

  await t.test('reject corrupt and unbootable builds and recover after activation failure', async () => {
    const old = await status('hub');
    const corrupt = await variant('hub');
    await fs.appendFile(join(corrupt.folder, 'server.mjs'), '\n// corrupt\n');
    await assert.rejects(cli('update', 'hub', corrupt.folder), /integrity verification/);
    const failed = await variant('hub', folder => fs.writeFile(join(folder, 'server.mjs'), 'process.exit(7);\n'));
    await assert.rejects(cli('update', 'hub', failed.folder), /failed isolated startup/);
    assert.equal((await status('hub')).processId, old.processId);
    const allowStartup = join(workspace, 'allow-committed-hub-startup');
    const badActivation = await variant('hub', async folder => {
      const entry = join(folder, 'server.mts');
      const script = await fs.readFile(entry, 'utf8');
      await fs.writeFile(
        entry,
        `if (!process.env.HOMEHUB_PREFLIGHT) {
        const { readFile, access } = await import('node:fs/promises');
        const active = JSON.parse(await readFile(${JSON.stringify(join(data, 'state', 'hub.json'))}, 'utf8'));
        if (active.active.buildId === ${JSON.stringify(old.active.buildId)}) process.exit(6);
        const trial = process.env.HOMEHUB_PLATFORM_TRIAL;
        if (trial && (await readFile(${JSON.stringify(join(install, 'platform.active'))}, 'utf8')).trim() !== trial) process.exit(8);
        const restoring = await readFile(${JSON.stringify(join(data, 'state', 'system-restore.json'))}, 'utf8').then(JSON.parse, () => null);
        if (restoring && restoring.phase !== 'committed') process.exit(9);
        if (!await access(${JSON.stringify(allowStartup)}).then(() => true, () => false)) process.exit(7);
      }\n` + script,
      );
    });
    try {
      const committed = await cli('update', 'hub', badActivation.folder);
      assert.equal(committed.restartPending, true);
      assert.equal((await state('hub')).active.buildId, badActivation.buildId);
      assert.equal((await state('hub')).previous.buildId, old.active.buildId);
    } finally {
      await fs.writeFile(allowStartup, 'ready');
    }
    await waitFor(async () => (await status('hub')).status === 'ready');
    assert.equal((await fetch(url + '/')).status, 200);
  });

  async function platformUpdate(candidate) {
    const update = join(workspace, 'platform-upgrade-' + candidate.buildId);
    const packages = join(update, 'artifacts');
    await fs.mkdir(packages, { recursive: true });
    await fs.cp(join(distribution, 'scripts'), join(update, 'scripts'), { recursive: true });
    for (const file of ['Start.cmd', 'Manage.cmd']) {
      await fs.copyFile(join(distribution, file), join(update, file));
    }
    const packageName = 'platform-' + candidate.buildId;
    await fs.rename(candidate.folder, join(packages, packageName));
    await fs.writeFile(join(packages, 'platform.latest'), packageName);
    return update;
  }

  await t.test('commit a verified Platform, refresh legacy entry points and keep component intent', async () => {
    const candidate = await variant('platform');
    const update = await platformUpdate(candidate);
    const oldRuntime = await platform();
    for (const name of ['HomeHub.exe', 'HomeHub-Updater.exe']) {
      await fs.copyFile(join(oldRuntime, name), join(install, name));
    }
    await ps('Update', ['platform', '-PackagesOnly'], update);
    assert.equal((await cli('verify-platform')).buildId, candidate.buildId);
    await waitFor(async () => (await status('hub')).status === 'ready');
    assert.equal((await status('camera')).desired, 'stopped');
    const confirmed = await platform();
    for (const name of ['HomeHub.exe', 'HomeHub-Updater.exe']) {
      assert.equal(await sha256(join(install, name)), await sha256(join(confirmed, 'HomeHub-Entry.exe')));
    }
    await assert.rejects(fs.access(join(install, 'platform.transaction')), { code: 'ENOENT' });
  });

  await t.test('the updated Platform removes replaced versions and keeps rollback available', async () => {
    await waitFor(async () => {
      const runtimes = await fs.readdir(join(install, 'runtime'));
      if (runtimes.length !== 1 || runtimes[0] !== (await cli('status')).platformBuildId) return false;
      for (const name of await fs.readdir(join(install, 'releases'))) {
        const current = await state(name).catch(() => null);
        if (!current) continue;
        const kept = [
          ...new Set([current.active.buildId, ...(current.previous ? [current.previous.buildId] : [])]),
        ].sort();
        if (JSON.stringify((await fs.readdir(join(install, 'releases', name))).sort()) !== JSON.stringify(kept))
          return false;
      }
      return true;
    }, 120000);
    const { active, previous } = await state('hub');
    for (const build of [active, previous].filter(Boolean)) {
      assert.equal((await release(join(install, 'releases', 'hub', build.buildId), 'hub')).buildId, build.buildId);
    }
  });

  await t.test(
    'keep and restart the committed Platform when the update owner is terminated during a live trial',
    async () => {
      const prior = await cli('status');
      const committed = prior.platformBuildId;
      const trace = join(data, 'trial-seen');
      const candidate = await variant('platform', async folder => {
        const path = join(folder, 'supervisor.mts');
        const script = await fs.readFile(path, 'utf8');
        assert.equal(script.split('await init();').length, 2, 'the supervisor has one place to hold the trial');
        // The held trial uses nothing that the supervisor imports. A trial that crashes tests another path.
        const hold =
          `(await import('node:fs')).writeFileSync(${JSON.stringify(trace)}, String(process.pid));\n` +
          'await new Promise(resolve => setTimeout(resolve, 20000));\n';
        await fs.writeFile(
          path,
          script.replace('await init();', () => hold + 'await init();'),
        );
      });
      const update = await platformUpdate(candidate);
      const process = spawn('powershell.exe', psArgs('Update', ['platform', '-PackagesOnly'], update), {
        cwd: update,
        env,
        windowsHide: true,
        stdio: 'ignore',
      });
      const exited = new Promise((resolve, reject) => {
        process.once('error', reject);
        process.once('exit', resolve);
      });
      try {
        await waitFor(async () =>
          fs.access(trace).then(
            () => true,
            () => false,
          ),
        );
        assert.equal((await fs.readFile(join(install, 'platform.active'), 'utf8')).trim(), committed);
        assert.equal(
          JSON.parse(await fs.readFile(join(install, 'platform.transaction'), 'utf8')).candidate,
          candidate.buildId,
        );
      } finally {
        process.kill();
        await exited;
      }
      await waitFor(async () => {
        const restored = await cli('status').catch(() => null);
        return (
          restored?.platformBuildId === committed &&
          restored.supervisorProcessId !== prior.supervisorProcessId &&
          restored.apps.find(app => app.id === 'hub')?.status === 'ready'
        );
      });
      await assert.rejects(fs.access(join(install, 'platform.transaction')), { code: 'ENOENT' });
    },
  );

  await t.test('recover an interrupted update after the supervisor is terminated', async () => {
    const prior = await state('hub');
    const journal = join(data, 'state', 'hub.transaction.json');
    await fs.writeFile(
      journal,
      JSON.stringify({
        from: prior.active,
        candidate: { buildId: id(), generation: id() },
        at: new Date().toISOString(),
      }),
    );
    const before = await cli('status');
    process.kill(before.supervisorProcessId);
    await waitFor(async () => {
      const next = await cli('status').catch(() => null);
      return (
        next &&
        before.supervisorProcessId !== next.supervisorProcessId &&
        next.apps.find(app => app.id === 'hub').status === 'ready'
      );
    });
    assert.deepEqual(await state('hub'), prior);
    await assert.rejects(fs.access(journal), { code: 'ENOENT' });
    assert.ok(
      (await cli('events')).some(
        item => item.id === 'hub' && item.action === 'recovery' && item.outcome === 'previousStateKept',
      ),
    );
  });

  await t.test('a damaged component journal keeps the supervisor and all unrelated components available', async () => {
    const prior = await state('lighting');
    const journal = join(data, 'state', 'lighting.transaction.json');
    const before = await cli('status');
    await fs.writeFile(journal, '{damaged version transaction');
    process.kill(before.supervisorProcessId);
    await waitFor(async () => {
      const next = await cli('status').catch(() => null);
      return (
        next?.versionRecovery.some(item => item.id === 'lighting' && item.status === 'journalUnavailable') &&
        next.apps.find(app => app.id === 'switcher').status === 'ready'
      );
    });
    assert.equal((await status('lighting')).reason, 'versionRecoveryRequired');
    assert.equal((await status('lighting')).routable, false);
    await assert.rejects(cli('start', 'lighting'), /Version transaction recovery is required/);
    assert.equal(await fs.readFile(journal, 'utf8'), '{damaged version transaction');
    const running = (await cli('status')).supervisorProcessId;
    await fs.writeFile(
      journal,
      JSON.stringify({
        from: prior.active,
        candidate: { buildId: id(), generation: id() },
        at: new Date().toISOString(),
      }),
    );
    await waitFor(async () => (await status('lighting')).status === 'ready');
    assert.equal((await cli('status')).supervisorProcessId, running);
    assert.deepEqual(await state('lighting'), prior);
    await assert.rejects(fs.access(journal), { code: 'ENOENT' });
  });

  await t.test(
    'committed updates and backups succeed through a locked version journal and a damaged event journal',
    async () => {
      const gate = join(workspace, 'allow-hub-activation');
      const journal = join(data, 'state', 'hub.transaction.json');
      const eventFile = join(data, 'events.json');
      const retained = await fs.readFile(eventFile);
      const candidate = await variant('hub', async folder => {
        const path = join(folder, 'server.mts');
        const script = await fs.readFile(path, 'utf8');
        await fs.writeFile(
          path,
          `if (process.env.HOMEHUB_PREFLIGHT) {
        const { access } = await import('node:fs/promises');
        const { setTimeout } = await import('node:timers/promises');
        if (await access(${JSON.stringify(journal)}).then(() => true, () => false)) {
          for (let count = 0; count < 400 && !await access(${JSON.stringify(gate)}).then(() => true, () => false); count++) await setTimeout(50);
        }
      }\n` + script,
        );
      });
      let locker, released, update;
      try {
        await fs.writeFile(eventFile, '{damaged events');
        update = cli('update', 'hub', candidate.folder);
        void update.catch(() => {});
        await waitFor(() =>
          fs.access(journal).then(
            () => true,
            () => false,
          ),
        );
        locker = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$f=[IO.File]::Open($env:HOMEHUB_TEST_JOURNAL,'Open','Read','ReadWrite'); try { [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }",
          ],
          { env: { ...env, HOMEHUB_TEST_JOURNAL: journal }, windowsHide: true },
        );
        released = once(locker, 'close');
        await Promise.race([
          once(locker.stdout, 'data').then(([value]) => assert.equal(value.toString().trim(), 'locked')),
          released.then(() => assert.fail('The journal holder exited early')),
        ]);
        await fs.writeFile(gate, 'ready');
        assert.equal((await update).buildId, candidate.buildId);
        assert.equal((await state('hub')).active.buildId, candidate.buildId);
        assert.equal((await cli('status')).versionRecovery.find(item => item.id === 'hub').status, 'cleanupPending');
        assert.equal((await cli('status')).eventJournal.status, 'journalUnavailable');
        const point = await cli('backup', 'lighting');
        await fs.access(join(data, 'backups', point.id, 'backup.json'));
        assert.equal(await fs.readFile(eventFile, 'utf8'), '{damaged events');
        await assert.rejects(cli('backup', 'hub'), /Version transaction recovery is required/);
      } finally {
        if (locker) {
          locker.stdin.end();
          await released;
        }
        await fs.writeFile(gate, 'ready');
        await update?.catch(() => {});
        await fs.writeFile(eventFile, retained);
      }
      const supervisor = (await cli('status')).supervisorProcessId;
      await waitFor(async () => {
        const next = await cli('status');
        return next.eventJournal.status === 'ready' && !next.versionRecovery.some(item => item.id === 'hub');
      });
      assert.equal((await cli('status')).supervisorProcessId, supervisor);
      assert.ok(
        (await cli('events')).some(
          entry => entry.id === 'hub' && entry.action === 'update' && entry.outcome === 'ready',
        ),
      );
      await fs.access(join(data, 'backups', (await cli('backup', 'hub')).id, 'backup.json'));
    },
  );

  await t.test('a damaged component state is one event in the journal, however many turns meet it', async () => {
    const file = join(data, 'state', 'lighting.json');
    const retained = await fs.readFile(file);
    const { processId } = await status('lighting');
    const failures = async () =>
      (await cli('events'))
        .filter(entry => entry.id === 'lighting' && entry.action === 'reconcile')
        .map(entry => entry.outcome);
    assert.deepEqual(await failures(), []);
    try {
      await fs.writeFile(file, '{"damaged":true}');
      await waitFor(async () => (await failures()).length > 0);
      await delay(6000); // At least two more turns.
      assert.deepEqual(await failures(), ['operationFailed']);
      assert.equal((await status('lighting')).reason, 'stateCheckFailed');
    } finally {
      await fs.writeFile(file, retained);
    }
    await waitFor(async () => (await status('lighting')).status === 'ready');
    assert.equal((await status('lighting')).processId, processId);
  });

  await t.test(
    'a new supervisor holds affected components during a failed rollback and retries after the state file is released',
    async () => {
      const prior = await Promise.all(['hub', 'lighting'].map(state));
      const entries = ['hub', 'lighting'].map((name, index) => ({
        id: name,
        before: prior[index],
        candidate: { buildId: prior[index].active.buildId, generation: id() },
      }));
      const journal = join(data, 'state', 'system-restore.json');
      const before = await cli('status');
      await fs.writeFile(journal, JSON.stringify({ format: 1, entries }));
      const stateFile = join(data, 'state', 'hub.json');
      await fs.writeFile(
        stateFile,
        JSON.stringify({
          ...prior[0],
          active: entries[0].candidate,
          previous: prior[0].active,
        }),
      );
      const locker = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$f=[IO.File]::Open($env:HOMEHUB_TEST_STATE,'Open','Read','ReadWrite'); try { [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }",
        ],
        { env: { ...env, HOMEHUB_TEST_STATE: stateFile }, windowsHide: true },
      );
      const released = once(locker, 'close');
      try {
        await Promise.race([
          once(locker.stdout, 'data').then(([value]) => assert.equal(value.toString().trim(), 'locked')),
          released.then(() => {
            throw new Error('State holder exited early');
          }),
        ]);
        process.kill(before.supervisorProcessId);
        await waitFor(async () => {
          const current = await cli('status').catch(() => null);
          return (
            current?.restoreRecovery.status === 'recoveryRequired' &&
            current.apps.find(app => app.id === 'switcher').status === 'ready'
          );
        });
        assert.equal((await status('hub')).reason, 'restoreRecoveryRequired');
        await assert.rejects(cli('restart', 'lighting'), /Restore recovery is required/);
        await fs.access(journal);
      } finally {
        locker.stdin.end();
        await released;
      }
      await waitFor(async () => {
        const next = await cli('status').catch(() => null);
        return (
          next &&
          before.supervisorProcessId !== next.supervisorProcessId &&
          next.apps.find(app => app.id === 'hub').status === 'ready'
        );
      });
      assert.deepEqual(await Promise.all(['hub', 'lighting'].map(state)), prior);
      await assert.rejects(fs.access(journal), { code: 'ENOENT' });
      assert.ok((await cli('events')).some(item => item.id === 'hub' && item.outcome === 'restoreReverted'));
    },
  );

  await t.test('a damaged restore journal preserves diagnostic access and blocks conflicting actions', async () => {
    const journal = join(data, 'state', 'system-restore.json');
    const before = await cli('status');
    const prior = await state('hub');
    await fs.writeFile(journal, '{damaged fixture');
    process.kill(before.supervisorProcessId);
    await waitFor(async () => (await cli('status').catch(() => null))?.restoreRecovery.status === 'journalUnavailable');
    await assert.rejects(cli('start', 'hub'), /Restore recovery is required/);
    assert.equal(await fs.readFile(journal, 'utf8'), '{damaged fixture');
    await fs.writeFile(
      journal,
      JSON.stringify({
        format: 1,
        entries: [{ id: 'hub', before: prior, candidate: { buildId: id(), generation: id() } }],
      }),
    );
    assert.equal((await cli('restore-recovery')).status, 'clear');
    await waitFor(async () => (await status('hub')).status === 'ready');
  });

  let portable, encryptedBackup;
  const passphrase = Buffer.from(crypto.randomUUID());
  t.after(() => passphrase.fill(0));
  await t.test('create and encrypt a portable backup containing independently verifiable code and data', async () => {
    await waitFor(async () => (await status('switcher')).status === 'ready');
    await database(
      "CREATE TABLE homehub_portable_marker (value TEXT); INSERT INTO homehub_portable_marker VALUES ('portable');",
      true,
    );
    portable = await cli('backup-portable', 'switcher');
    const directory = join(data, 'backups', portable.id);
    assert.equal((await release(join(directory, 'platform'), 'platform')).id, 'platform');
    assert.equal(
      (await release(join(directory, 'releases/switcher'), 'switcher')).buildId,
      (await state('switcher')).active.buildId,
    );
    const settings = JSON.parse(await fs.readFile(join(directory, 'system-settings.json'), 'utf8'));
    assert.equal(settings.format, 1);
    assert.ok(settings.reconfigure.includes('lanCertificate'));
    await assert.rejects(fs.access(join(directory, 'lan-key.pem')), { code: 'ENOENT' });
    const external = join(workspace, 'external-backups');
    await fs.mkdir(external);
    const result = await archiveCli(await platform(), passphrase, 'backup-export', portable.id, external);
    assert.equal(result.verified, true);
    assert.equal(result.encrypted, true);
    encryptedBackup = join(external, result.file);
  });

  await t.test('mixed schema components can be updated, backed up, rolled back and restored', async () => {
    const originalHub = await state('hub');
    const layout = generation => join(data, 'apps', 'hub', generation);
    const original = join(layout(originalHub.active.generation), 'settings-v1.json');
    const other = await state('switcher');
    await fs.writeFile(original, '{"theme":"dark"}');
    const runtime = await variant('platform', async folder => {
      const config = join(folder, 'apps.json');
      const spec = JSON.parse(await fs.readFile(config, 'utf8'));
      Object.assign(spec.apps.hub, {
        dataSchema: 2,
        persistent: ['settings-v2.json'],
        requiredPersistent: ['settings-v2.json'],
        historicalData: { 1: { persistent: ['settings-v1.json'], requiredPersistent: ['settings-v1.json'] } },
      });
      await fs.writeFile(config, JSON.stringify(spec));
      await fs.appendFile(
        join(folder, 'data-migrations.mts'),
        `
        {
          const { readFile, rename } = await import('node:fs/promises');
          const { join } = await import('node:path');
          dataMigrations.set('hub', new Map([[1, folder => rename(join(folder, 'settings-v1.json'), join(folder, 'settings-v2.json'))]]));
          dataValidators.set('hub', new Map([[2, async folder => {
            if (JSON.parse(await readFile(join(folder, 'settings-v2.json'), 'utf8')).theme !== 'dark') throw new Error('Invalid theme');
          }]]));
        }`,
      );
    });
    await ps('Update', ['platform', '-PackagesOnly'], await platformUpdate(runtime));
    const v1 = await cli('backup', 'hub');
    const newer = await variant('hub');
    const { files, ...manifest } = await release(newer.folder, 'hub');
    await seal(newer.folder, { ...manifest, dataSchema: 2 });
    const damaged = await variant('hub', async folder => {
      const server = join(folder, 'server.mts');
      const original = await fs.readFile(server, 'utf8');
      await fs.writeFile(
        server,
        `
        if (process.env.HOMEHUB_PREFLIGHT === '1') {
          const { dirname, join } = await import('node:path');
          const { access, writeFile } = await import('node:fs/promises');
          const path = join(dirname(process.env.HOMEHUB_STOP_FILE), 'settings-v2.json');
          if (await access(path).then(() => true, () => false)) {
            await writeFile(path, '{"theme":"broken"}');
          }
        }
      ` + original,
      );
    });
    const { files: damagedFiles, ...damagedManifest } = await release(damaged.folder, 'hub');
    await seal(damaged.folder, { ...damagedManifest, dataSchema: 2 });
    await assert.rejects(cli('update', 'hub', damaged.folder), /failed validation/);
    assert.deepEqual(await state('hub'), originalHub);
    assert.equal(await fs.readFile(original, 'utf8'), '{"theme":"dark"}');
    await cli('update', 'hub', newer.folder);
    let current = await state('hub');
    const v2File = join(layout(current.active.generation), 'settings-v2.json');
    assert.equal(await fs.readFile(v2File, 'utf8'), '{"theme":"dark"}');
    assert.equal(await fs.readFile(original, 'utf8'), '{"theme":"dark"}');
    assert.equal(
      JSON.parse(await fs.readFile(join(layout(current.active.generation), '.homehub-data.json'))).version,
      2,
    );
    const saved = await cli('backup', 'all');
    assert.equal(
      await fs.readFile(join(data, 'backups', saved.id, 'hub', 'settings-v2.json'), 'utf8'),
      '{"theme":"dark"}',
    );
    await cli('rollback', 'hub');
    current = await state('hub');
    assert.equal(current.active.buildId, originalHub.active.buildId);
    assert.equal(
      await fs.readFile(join(layout(current.active.generation), 'settings-v1.json'), 'utf8'),
      '{"theme":"dark"}',
    );
    await cli('update', 'hub', newer.folder);
    await cli('restore', 'hub', v1.id);
    current = await state('hub');
    assert.equal(current.active.buildId, originalHub.active.buildId);
    assert.equal(
      JSON.parse(await fs.readFile(join(layout(current.active.generation), '.homehub-data.json'))).version,
      1,
    );
    assert.equal(
      await fs.readFile(join(layout(current.active.generation), 'settings-v1.json'), 'utf8'),
      '{"theme":"dark"}',
    );
    assert.deepEqual(await state('switcher'), other);
  });

  await t.test(
    'the sealed Platform starts the shadow agent and keeps device engines stopped after restart',
    async () => {
      const runtime = await platform();
      const manifest = await release(runtime, 'platform');
      assert.equal(manifest.clusterShadow, 1);
      assert.equal(manifest.clusterEnrollmentGuard, 1);
      const files = await fs.readdir(join(runtime, 'cluster'));
      assert.ok(files.includes('agent.mts'));
      assert.ok(!files.includes('lab.mts'));
      assert.ok(!files.includes('lighting-dispatch.mts'));
      assert.equal((await cli('cluster-status')).mode, 'standalone');
      const config = ['http://127.0.0.1:54321', crypto.randomUUID(), 'sb_publishable_fixture', 'Shadow fixture'];
      await assert.rejects(cli('cluster-shadow', ...config), /Stop all managed hardware components/);
      for (const app of (await cli('status')).apps) {
        if (app.id !== 'hub' && app.desired === 'running') await cli('stop', app.id);
      }
      assert.equal((await cli('cluster-shadow', ...config)).state, 'signInRequired');
      assert.equal((await cli('cluster-status')).lightingPilot.state, 'disabled');
      await assert.rejects(
        cli('cluster-lighting-pilot', 'enable', crypto.randomUUID(), '192.168.0.112'),
        /Lighting pilot readiness failed/,
      );
      await assert.rejects(cli('start', 'lighting'), /unavailable in shadow mode/);
      await assert.rejects(cli('restore', 'all', '0'.repeat(32)), /unavailable in shadow mode/);
      await assert.rejects(cli('cluster-plan', 'climate'), /Synchronize an approved shadow installation/);
      await assert.rejects(
        cli('cluster-power-preflight', 'lighting', crypto.randomUUID(), '192.168.0.112'),
        /Synchronize an approved shadow installation/,
      );
      const lighting = await artifact('lighting');
      const lightingManifest = await release(lighting, 'lighting');
      assert.equal(lightingManifest.clusterPowerPreflight, 1);
      assert.equal(lightingManifest.clusterPowerWorker, 4);
      await assert.rejects(
        exec(join(lighting, registry.apps.lighting.entry), ['--homehub-power-preflight', '0x23', '127.0.0.1'], {
          cwd: workspace,
          env,
          windowsHide: true,
          timeout: 12000,
        }),
        /Lighting identity or main channel readback was not verified/,
      );
      const { openLightingWorker } = await import(pathToFileURL(join(runtime, 'cluster', 'lighting-wire.mts')));
      const lightingEntry = join(lighting, registry.apps.lighting.entry);
      const worker = await openLightingWorker(lightingEntry, AbortSignal.timeout(45000), env);
      try {
        assert.equal(worker.active, true);
        await assert.rejects(async () => {
          const unexpected = await openLightingWorker(lightingEntry, AbortSignal.timeout(15000), env);
          await unexpected.close();
        }, /Lighting worker was unavailable/);
        // An independent offline run can reserve its own namespace without
        // releasing the first worker or acquiring the production reservation.
        const independent = await openLightingWorker(lightingEntry, AbortSignal.timeout(15000), {
          ...env,
          HOMEHUB_LIGHTING_TEST_SCOPE: id(),
        });
        try {
          assert.equal(independent.active, true);
          await assert.rejects(
            independent.inspect({ deviceId: crypto.randomUUID(), vendorRef: '0x23', address: '192.168.0.112' }),
            /Lighting target or coordinator was unavailable/,
          );
          assert.equal(worker.active, true);
        } finally {
          await independent.close();
        }
        await assert.rejects(
          worker.dispatch(
            { deviceId: crypto.randomUUID(), vendorRef: '0x23', address: '192.168.0.112' },
            {
              origin: config[0],
              home: config[1],
              node: crypto.randomUUID(),
              publishableKey: config[2],
              accessToken: 'invalid',
            },
            { occurrenceUtc: new Date().toISOString(), power: true, deviceRevision: 1, definitionRevision: 1 },
          ),
          /Lighting target or coordinator was unavailable/,
        );
        assert.equal(worker.active, true);
      } finally {
        await worker.close();
      }
      const replacement = await openLightingWorker(lightingEntry, AbortSignal.timeout(15000), env);
      await replacement.close();
      const { schedulePreview } = await import(pathToFileURL(join(runtime, 'cluster', 'schedule-preview.mts')));
      for (const adapter of ['climate', 'lighting']) {
        const bundle = await artifact(adapter);
        assert.equal((await release(bundle, adapter)).clusterSchedulePreview, 1);
        const device = crypto.randomUUID();
        const schedule = crypto.randomUUID();
        const input = {
          afterUtc: '2026-12-06T18:50:00Z',
          throughUtc: '2026-12-06T19:10:00Z',
          catalog: {
            cursor: 1,
            items: [
              {
                id: device,
                revision: 1,
                value: {
                  adapter,
                  name: 'Schedule fixture',
                  room: '',
                  vendorRef: adapter === 'climate' ? '112233445566' : '0x23',
                },
              },
            ],
          },
          definitions: {
            adapter,
            cursor: 1,
            items: [
              {
                id: schedule,
                revision: 1,
                kind: 'schedule',
                value: {
                  name: 'Schedule fixture',
                  cadence: 'weekly',
                  days: [6],
                  time: '21:00',
                  end: null,
                  at: null,
                  enabled: true,
                  devices: [device],
                  profile: null,
                  skipUtc: null,
                  pausedUntil: null,
                  action: adapter === 'climate' ? { power: 1 } : { main_power: true },
                },
              },
            ],
          },
        };
        const plan = await schedulePreview(join(bundle, registry.apps[adapter].entry), input);
        assert.equal(plan.adapter, adapter);
        assert.equal(plan.writeReady, false);
        assert.equal(plan.operations.length, 1);
        assert.equal(plan.operations[0].occurrenceUtc, '2026-12-06T19:00:00.000000Z');
        assert.equal(plan.operations[0].members[0].scheduleId, schedule);
      }
      await cli('shutdown');
      await cli('wait-exit');
      const launcher = spawn(join(runtime, 'HomeHub.exe'), ['--supervise'], {
        cwd: runtime,
        env,
        windowsHide: true,
        stdio: 'ignore',
      });
      launcher.unref();
      await waitFor(async () => (await status('hub').catch(() => null))?.status === 'ready');
      const after = await cli('status');
      assert.equal(after.cluster.mode, 'shadow');
      assert.equal(after.cluster.writeReady, false);
      assert.equal(after.lan.listening, false);
      assert.ok(after.apps.every(app => app.id === 'hub' || (app.processId === null && app.desired !== 'running')));
      await assert.rejects(cli('start', 'climate'), /unavailable in shadow mode/);
      await cli('shutdown');
      await cli('wait-exit');
      await fs.unlink(join(data, 'state', 'cluster-shadow.json'));
      const recovered = spawn(join(runtime, 'HomeHub.exe'), ['--supervise'], {
        cwd: runtime,
        env,
        windowsHide: true,
        stdio: 'ignore',
      });
      recovered.unref();
      await waitFor(async () => (await status('hub').catch(() => null))?.status === 'ready');
      const protectedStatus = await cli('status');
      assert.equal(protectedStatus.cluster.state, 'configurationError');
      assert.equal(protectedStatus.cluster.mode, 'shadow');
      assert.equal(protectedStatus.lan.listening, false);
      assert.ok(protectedStatus.apps.every(app => app.id === 'hub' || app.processId === null));
      await assert.rejects(cli('start', 'lighting'), /unavailable in shadow mode/);
    },
  );

  await t.test('migrate a legacy SQLite database without modifying the source', async migration => {
    const oldData = join(legacy, 'SwitcherLocal');
    const oldDb = join(oldData, 'switcher.sqlite3');
    await fs.mkdir(oldData, { recursive: true });
    const seed = new DatabaseSync(oldDb);
    try {
      seed.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE homehub_acceptance (value TEXT); INSERT INTO homehub_acceptance VALUES ('legacy');",
      );
      await cli('shutdown');
      await cli('wait-exit');
      const newWorkspace = await testWorkspace(migration, 'migration');
      env.HOMEHUB_INSTALL = join(newWorkspace, 'install');
      env.HOMEHUB_DATA = join(newWorkspace, 'data');
      const readNode = async (cmd, ...args) => {
        const key = (await fs.readFile(join(env.HOMEHUB_INSTALL, 'platform.active'), 'utf8')).trim();
        const runtime = join(env.HOMEHUB_INSTALL, 'runtime', key);
        const { stdout } = await exec(
          join(runtime, 'node.exe'),
          ['--no-warnings', join(runtime, 'cli.mjs'), cmd, ...args],
          {
            cwd: newWorkspace,
            env,
            windowsHide: true,
          },
        );
        return JSON.parse(stdout);
      };
      await fs.mkdir(env.HOMEHUB_DATA, { recursive: true });
      await fs.writeFile(join(env.HOMEHUB_DATA, 'homehub.json'), JSON.stringify({ ports }));
      try {
        await ps('Manage', ['migrate', 'switcher', oldData]);
        const next = JSON.parse(await fs.readFile(join(env.HOMEHUB_DATA, 'state/switcher.json'), 'utf8'));
        const db = new DatabaseSync(
          join(env.HOMEHUB_DATA, 'apps', 'switcher', next.active.generation, 'switcher.sqlite3'),
        );
        try {
          assert.equal(db.prepare('SELECT value FROM homehub_acceptance').get().value, 'legacy');
          db.exec("UPDATE homehub_acceptance SET value='new';");
          assert.equal(seed.prepare('SELECT value FROM homehub_acceptance').get().value, 'legacy');
        } finally {
          db.close();
        }
        if (portable) {
          // Remove only the synthetic installation pointer and retain its data to test a missing component.
          await readNode('stop', 'switcher');
          await fs.unlink(join(env.HOMEHUB_DATA, 'state/switcher.json'));
          const build = (await fs.readFile(join(env.HOMEHUB_INSTALL, 'platform.active'), 'utf8')).trim();
          const imported = await archiveCli(
            join(env.HOMEHUB_INSTALL, 'runtime', build),
            passphrase,
            'backup-import',
            encryptedBackup,
          );
          assert.deepEqual(imported, { id: portable.id, portable: true, verified: true });
          const restored = await readNode('restore-portable', 'all', portable.id);
          assert.deepEqual(restored.restored, ['switcher']);
          const pointer = JSON.parse(await fs.readFile(join(env.HOMEHUB_DATA, 'state/switcher.json'), 'utf8'));
          assert.equal(pointer.desired, 'stopped');
          const restoredDb = new DatabaseSync(
            join(env.HOMEHUB_DATA, 'apps', 'switcher', pointer.active.generation, 'switcher.sqlite3'),
          );
          try {
            assert.equal(restoredDb.prepare('SELECT value FROM homehub_portable_marker').get().value, 'portable');
          } finally {
            restoredDb.close();
          }
        }
      } finally {
        await readNode('shutdown').catch(() => {});
        await readNode('wait-exit').catch(() => {});
      }
    } finally {
      seed.close();
    }
  });
});
