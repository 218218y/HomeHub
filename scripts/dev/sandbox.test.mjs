import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { components, root } from './config.mts';
import { sandboxDirectory } from './control.mts';
import { startLightingSandbox } from './lighting.mts';
import { startComponent } from './server.mts';

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function until(predicate) {
  const deadline = Date.now() + 12000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Lighting Sandbox transition timed out.');
    await delay(100);
  }
}

test(
  'Lighting source Sandbox authenticates, verifies commands, streams state and reloads safely',
  { timeout: 90000 },
  async t => {
    assert.ok(process.env.HOMEHUB_DEV_PYTHON, 'Run Dev.cmd verify-sandbox.');
    const state = join(root, '.test-state');
    await mkdir(state, { recursive: true });
    const workspace = await mkdtemp(join(state, 'lighting-sandbox-'));
    const profile = 'test-lighting-' + randomUUID();
    const data = await sandboxDirectory(profile);
    let browser, frontend, backend, snapshots;
    t.after(async () => {
      await browser?.close();
      await Promise.all([frontend?.close(), backend?.close()]);
      await Promise.all(
        [workspace, data, snapshots].filter(Boolean).map(path => rm(path, { recursive: true, force: true })),
      );
    });
    const sourceRoot = join(workspace, 'apps/lighting');
    const shared = join(workspace, 'shared/ui');
    await Promise.all(
      ['apps/lighting', 'hub', 'scripts/dev'].map(path => mkdir(join(workspace, path), { recursive: true })),
    );
    await Promise.all([
      cp(join(root, 'shared/python/local_home/local_home'), join(workspace, 'shared/python/local_home/local_home'), {
        recursive: true,
      }),
      cp(join(root, 'shared/ui'), shared, { recursive: true }),
      cp(components.lighting.source, join(sourceRoot, 'web'), { recursive: true }),
      copyFile(join(root, 'hub/tsconfig.json'), join(workspace, 'hub/tsconfig.json')),
      copyFile(join(root, 'tsconfig.base.json'), join(workspace, 'tsconfig.base.json')),
      copyFile(join(root, 'tsconfig.web.json'), join(workspace, 'tsconfig.web.json')),
      copyFile(join(root, 'scripts/dev/lighting_sandbox.py'), join(workspace, 'scripts/dev/lighting_sandbox.py')),
      ...(await readdir(join(root, 'apps/lighting')))
        .filter(file => file.endsWith('.py'))
        .map(file => copyFile(join(root, 'apps/lighting', file), join(sourceRoot, file))),
    ]);
    // A different build may have left valid-looking timestamp-based bytecode.
    const python = join(sourceRoot, 'run.py');
    const source = await readFile(python);
    const oldSource = Buffer.alloc(source.length, ' ');
    oldSource.write('raise RuntimeError("stale Lighting source was loaded")\n');
    const timestamp = new Date('2026-01-01T00:00:00Z');
    await writeFile(python, oldSource);
    await utimes(python, timestamp, timestamp);
    await promisify(execFile)(process.env.HOMEHUB_DEV_PYTHON, ['-I', '-m', 'py_compile', python], {
      windowsHide: true,
    });
    await writeFile(python, source);
    await utimes(python, timestamp, timestamp);
    const port = await freePort();
    const backendPort = await freePort();
    const app = {
      ...components.lighting,
      source: join(sourceRoot, 'web'),
      port,
      backendPort,
      origin: 'http://127.0.0.1:' + port,
    };
    backend = await startLightingSandbox(app, process.env.HOMEHUB_DEV_PYTHON, { workspace, profile });
    frontend = await startComponent(
      app,
      ['lighting'],
      { ...components, lighting: app },
      { sandbox: backend, sharedDirectory: shared },
    );
    const origin = app.origin;
    const api = origin + '/api/lighting';
    const initial = backend.snapshot().pid;
    assert.equal((await fetch('http://127.0.0.1:' + backendPort + '/health')).status, 403);
    assert.equal((await fetch(api + '/overview')).status, 401);
    for (const path of ['/api/mock-only', '/health/homehub', '/stream']) {
      assert.equal((await fetch(origin + path)).status, 404);
    }
    const oldCookie = 'yeelight_diagnostics=packaged-session';
    assert.equal(
      (await fetch(api + '/overview', { headers: { Cookie: oldCookie, 'X-Lighting-Client': 'web' } })).status,
      401,
    );

    const playwright = process.env.PLAYWRIGHT_PATH ?? join(root, 'node_modules/playwright/index.mjs');
    const { chromium } = await import(pathToFileURL(playwright).href);
    const executablePath =
      process.env.BROWSER_PATH ??
      join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe');
    browser = await chromium.launch({ executablePath });
    const page = await browser.newPage();
    const response = await page.goto(origin);
    assert.equal(response.status(), 200);
    await page.getByText('DEV SANDBOX', { exact: false }).waitFor();
    const cookies = await page.context().cookies();
    assert.deepEqual(
      cookies.map(cookie => [cookie.name, cookie.httpOnly, cookie.sameSite]),
      [['homehub_dev_lighting_' + port, true, 'Strict']],
    );
    const cookie = cookies[0].name + '=' + cookies[0].value;
    const headers = { Cookie: cookie, Origin: origin, 'X-Lighting-Client': 'web', 'Content-Type': 'application/json' };
    assert.equal(
      (await fetch(api + '/overview', { headers: { ...headers, Origin: components.hub.origin } })).status,
      403,
    );
    const overview = () => fetch(api + '/overview', { headers }).then(res => res.json());
    const first = await overview();
    assert.ok(first.online);
    await page.locator('.connection[data-online="true"]').waitFor();
    await page.evaluate(() => {
      globalThis.homeHubSandboxSession = true;
    });
    const socketSnapshot = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket('ws://' + location.host + '/api/events');
          const timer = setTimeout(() => {
            ws.close();
            reject(new Error('No Lighting update'));
          }, 7000);
          ws.onmessage = event => {
            clearTimeout(timer);
            ws.close();
            resolve(JSON.parse(event.data));
          };
          ws.onerror = () => {
            clearTimeout(timer);
            ws.close();
            reject(new Error('Lighting WebSocket failed'));
          };
        }),
    );
    assert.equal(socketSnapshot.device.id, first.device.id);
    const change = await fetch(api + '/devices/' + first.device.id + '/state', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ main_brightness: 57 }),
    });
    assert.equal(change.status, 200);
    assert.equal((await change.json()).outcome.state, 'verified');
    assert.equal((await overview()).state.main_brightness, 57);
    const profileSaved = await fetch(api + '/profiles', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Sandbox regression', action: { main_brightness: 57 } }),
    });
    assert.equal(profileSaved.status, 201);
    snapshots = await sandboxDirectory(profile + '-snapshots');
    const { path: backup } = await backend.saveSnapshot();
    const manifest = JSON.parse(await readFile(join(backup, 'snapshot.json'), 'utf8'));
    const bytes = await readFile(join(backup, manifest.database));
    assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(manifest.mode, 'sandbox');
    assert.ok(bytes.includes(Buffer.from('Sandbox regression')));

    const css = join(app.source, 'app.css');
    await writeFile(css, (await readFile(css, 'utf8')) + '\n:root { --sandbox-hmr: active; }');
    await page.waitForFunction(
      () => getComputedStyle(document.documentElement).getPropertyValue('--sandbox-hmr').trim() === 'active',
    );
    assert.equal(backend.snapshot().pid, initial);
    const original = source.toString('utf8');
    const edit = async text => {
      await writeFile(python + '.new', text);
      await rename(python + '.new', python);
    };
    await edit(original + '\ninvalid =\n');
    await until(() => backend.snapshot().phase === 'error');
    assert.equal((await fetch(api + '/overview', { headers })).status, 503);
    assert.equal(backend.snapshot().pid, null);
    await assert.rejects(fetch('http://127.0.0.1:' + backendPort + '/health'));
    await page.locator('.connection[data-online="false"]').waitFor();
    await edit(original + '\n# Verified source reload\n');
    await until(() => backend.snapshot().phase === 'ready' && backend.snapshot().pid !== initial);
    assert.equal((await fetch(api + '/overview', { headers })).status, 401);
    await page.locator('.connection[data-online="true"]').waitFor();
    assert.equal(await page.evaluate(() => globalThis.homeHubSandboxSession), true);
    const persisted = await page.request.get(api + '/profiles', { headers: { 'X-Lighting-Client': 'web' } });
    assert.equal(persisted.status(), 200);
    assert.equal((await persisted.json())[0].name, 'Sandbox regression');

    await browser.close();
    await Promise.all([frontend.close(), backend.close()]);
    frontend = backend = null;
    await assert.rejects(fetch(origin + '/health'));
    await assert.rejects(fetch('http://127.0.0.1:' + backendPort + '/health'));
  },
);
