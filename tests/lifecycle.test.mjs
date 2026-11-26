import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { release, seal } from '../platform/integrity.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));
const distribution = resolve(process.env.HOMEHUB_TEST_DISTRIBUTION || source);
const exec = promisify(execFile);
const artifact = async id => join(distribution, 'artifacts', (await fs.readFile(join(distribution, 'artifacts', id + '.latest'), 'utf8')).trim());
const id = () => crypto.randomUUID().replaceAll('-', '');

async function reserve(keys) {
  const sockets = [];
  const ports = {};
  try {
    for (const key of keys) {
      const socket = createServer();
      sockets.push(socket);
      ports[key] = await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.listen(0, '127.0.0.1', () => resolve(socket.address().port));
      });
    }
  } finally { await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve)))); }
  return ports;
}

test('Windows release lifecycle in an isolated installation', { timeout: 300000 }, async t => {
  const root = join(source, '.test-state');
  await fs.mkdir(root, { recursive: true });
  const workspace = await fs.mkdtemp(join(root, 'lifecycle-'));
  const data = join(workspace, 'data');
  const install = join(workspace, 'install');
  const legacy = join(workspace, 'legacy');
  const env = { ...process.env, HOMEHUB_DATA: data, HOMEHUB_INSTALL: install,
    LOCALAPPDATA: legacy, ProgramData: join(workspace, 'legacy-system') };
  const expected = ['hub', 'camera', 'dreame', 'climate', 'lighting', 'switcher'];
  const ports = await reserve([...expected, 'go2rtc', 'rtsp', 'webrtc']);
  const url = 'http://127.0.0.1:' + ports.hub;
  const cameraUrl = 'http://127.0.0.1:' + ports.camera;
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(join(data, 'homehub.json'), JSON.stringify({ ports }));

  const ps = (script, args = [], from = distribution) => exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', join(from, 'scripts', script + '.ps1'), ...args,
  ], { cwd: from, env, windowsHide: true });
  const platform = async () => join(install, 'runtime', (await fs.readFile(join(install, 'platform.active'), 'utf8')).trim());
  const cli = async (command, ...args) => {
    const runtime = await platform();
    const { stdout } = await exec(join(runtime, 'node.exe'), ['--no-warnings', join(runtime, 'cli.mjs'), command, ...args], {
      cwd: workspace, env, windowsHide: true,
    });
    return JSON.parse(stdout);
  };
  const status = async name => (await cli('status')).apps.find(app => app.id === name);
  const state = async name => JSON.parse(await fs.readFile(join(data, 'state', name + '.json'), 'utf8'));
  const database = async (statement, write = false) => {
    const pointer = await state('switcher');
    const db = new DatabaseSync(join(data, 'apps', 'switcher', pointer.active.generation, 'switcher.sqlite3'), { timeout: 4000 });
    try { return write ? db.exec(statement) : db.prepare(statement).get()?.value; }
    finally { db.close(); }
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
  const waitFor = async predicate => {
    const limit = Date.now() + 40000;
    while (Date.now() < limit) {
      if (await predicate()) return;
      await delay(250);
    }
    assert.fail('Timed out waiting for expected component state');
  };
  t.after(async () => {
    await cli('shutdown').catch(() => {});
    await cli('wait-exit').catch(() => {});
  });

  let installed = false;
  await t.test('install, identify and link all packaged components', async () => {
    await ps('Install', ['all', '-PackagesOnly']);
    installed = true;
    const { apps } = await cli('status');
    assert.deepEqual(apps.map(app => [app.id, app.status]), expected.map(name => [name, 'ready']));
    assert.equal(apps.find(app => app.id === 'camera').dependency.ready, true);
    const redirect = await fetch(url + '/cameras/recordings?age=2', { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), cameraUrl + '/cameras/recordings/?age=2');
    const endpoints = await fetch(url + '/api/v1/system/apps').then(response => response.json());
    assert.equal(endpoints.apiVersion, 1);
    assert.equal(endpoints.apps.length, 6);
    const rejected = await fetch(url + '/api/v1/system/apps/camera/stop', {
      method: 'POST', headers: { Origin: 'https://example.invalid', 'X-HomeHub-Client': 'management' },
    });
    assert.equal(rejected.status, 403);
  });
  if (!installed) return;

  await t.test('copy existing browser preferences across camera origins', async () => {
    const playwright = process.env.PLAYWRIGHT_PATH;
    if (!playwright) return t.diagnostic('PLAYWRIGHT_PATH was empty; browser check skipped');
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
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.goto(url + '/cameras/');
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      assert.equal(await page.evaluate(() => localStorage.getItem('camera-hub.layout.v1')), '{"columns":"3"}');
    } finally { await browser.close(); }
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
      assert.equal((await cli('doctor')).components.find(item => item.id === 'camera').listeners[0].processId, process.pid);
      await assert.rejects(cli('start', 'camera'), /Port conflict/);
      assert.equal(other.listening, true);
      await cli('stop', 'camera');
    } finally { await new Promise(resolve => other.close(resolve)); }
    await cli('shutdown');
    await cli('wait-exit');
    await ps('Manage', ['status']);
    await waitFor(async () => (await status('hub')).status === 'ready');
    assert.equal((await status('camera')).status, 'stopped');
    assert.equal((await fetch(url + '/manage/')).status, 200);
  });

  await t.test('update one component, snapshot SQLite with WAL, roll back and restore', async () => {
    const old = await status('switcher');
    const hub = await status('hub');
    const fixture = 'CREATE TABLE IF NOT EXISTS homehub_acceptance (value TEXT); ';
    await database(fixture + "INSERT INTO homehub_acceptance VALUES ('before-update');", true);
    const candidate = await variant('switcher');
    await cli('update', 'switcher', candidate.folder);
    assert.equal((await status('switcher')).active.buildId, candidate.buildId);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'before-update');
    await database("UPDATE homehub_acceptance SET value='after-update';", true);
    const { id: backup } = await cli('backup', 'all');
    await cli('rollback', 'switcher');
    assert.equal((await status('switcher')).active.buildId, old.active.buildId);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'before-update');
    await cli('restore', 'switcher', backup);
    assert.equal(await database('SELECT value FROM homehub_acceptance'), 'after-update');
    assert.equal((await status('hub')).processId, hub.processId);
    assert.equal((await cli('backups'))[0].id, backup);
  });

  await t.test('reject corrupt and unbootable builds and recover after activation failure', async () => {
    const old = await status('hub');
    const corrupt = await variant('hub');
    await fs.appendFile(join(corrupt.folder, 'server.mjs'), '\n// corrupt\n');
    await assert.rejects(cli('update', 'hub', corrupt.folder), /integrity verification/);
    const failed = await variant('hub', folder => fs.writeFile(join(folder, 'server.mjs'), 'process.exit(7);\n'));
    await assert.rejects(cli('update', 'hub', failed.folder), /failed isolated startup/);
    assert.equal((await status('hub')).processId, old.processId);
    const badActivation = await variant('hub', async folder => {
      const entry = join(folder, 'server.mjs');
      const script = await fs.readFile(entry, 'utf8');
      await fs.writeFile(entry, 'if (process.env.HOMEHUB_PORT === ' + JSON.stringify(String(ports.hub)) +
        ') process.exit(7);\n' + script);
    });
    await assert.rejects(cli('update', 'hub', badActivation.folder), /previous build and data were restored/);
    assert.equal((await status('hub')).active.buildId, old.active.buildId);
    assert.equal((await fetch(url + '/')).status, 200);
  });

  await t.test('switch the supervisor runtime and keep component intent', async () => {
    const candidate = await variant('platform');
    const update = join(workspace, 'platform-upgrade');
    const packages = join(update, 'artifacts');
    await fs.mkdir(packages, { recursive: true });
    await fs.cp(join(distribution, 'scripts'), join(update, 'scripts'), { recursive: true });
    for (const file of ['Start.cmd', 'Manage.cmd']) {
      await fs.copyFile(join(distribution, file), join(update, file));
    }
    const packageName = 'platform-' + candidate.buildId;
    await fs.rename(candidate.folder, join(packages, packageName));
    await fs.writeFile(join(packages, 'platform.latest'), packageName);
    await ps('Update', ['platform', '-PackagesOnly'], update);
    assert.equal((await cli('verify-platform')).buildId, candidate.buildId);
    await waitFor(async () => (await status('hub')).status === 'ready');
    assert.equal((await status('camera')).desired, 'stopped');
  });

  await t.test('migrate a legacy SQLite database without modifying the source', async () => {
    const oldData = join(legacy, 'SwitcherLocal');
    const oldDb = join(oldData, 'switcher.sqlite3');
    await fs.mkdir(oldData, { recursive: true });
    const seed = new DatabaseSync(oldDb);
    try {
      seed.exec("PRAGMA journal_mode=WAL; CREATE TABLE homehub_acceptance (value TEXT); INSERT INTO homehub_acceptance VALUES ('legacy');");
      await cli('shutdown');
      await cli('wait-exit');
      const newWorkspace = await fs.mkdtemp(join(root, 'migration-'));
      env.HOMEHUB_INSTALL = join(newWorkspace, 'install');
      env.HOMEHUB_DATA = join(newWorkspace, 'data');
      const readNode = async cmd => {
        const key = (await fs.readFile(join(env.HOMEHUB_INSTALL, 'platform.active'), 'utf8')).trim();
        const runtime = join(env.HOMEHUB_INSTALL, 'runtime', key);
        const { stdout } = await exec(join(runtime, 'node.exe'), ['--no-warnings', join(runtime, 'cli.mjs'), cmd], {
          cwd: newWorkspace, env, windowsHide: true,
        });
        return JSON.parse(stdout);
      };
      await fs.mkdir(env.HOMEHUB_DATA, { recursive: true });
      await fs.writeFile(join(env.HOMEHUB_DATA, 'homehub.json'), JSON.stringify({ ports }));
      try {
        await ps('Manage', ['migrate', 'switcher', oldData]);
        const next = JSON.parse(await fs.readFile(join(env.HOMEHUB_DATA, 'state/switcher.json'), 'utf8'));
        const db = new DatabaseSync(join(env.HOMEHUB_DATA, 'apps', 'switcher', next.active.generation, 'switcher.sqlite3'));
        try {
          assert.equal(db.prepare('SELECT value FROM homehub_acceptance').get().value, 'legacy');
          db.exec("UPDATE homehub_acceptance SET value='new';");
          assert.equal(seed.prepare('SELECT value FROM homehub_acceptance').get().value, 'legacy');
        } finally { db.close(); }
      } finally {
        await readNode('shutdown').catch(() => {});
        await readNode('wait-exit').catch(() => {});
      }
    } finally { seed.close(); }
  });
});
