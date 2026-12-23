const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { createServer } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function testPort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

(async () => {
  const temporary = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(temporary, 'camera-watchdog-test-'));
  const launcher = path.join(directory, 'Start.ps1');
  const port = await testPort();
  let watcher;
  try {
    await fs.copyFile(path.join(__dirname, '..', 'Start.ps1'), launcher);
    // The mock HTTP server needs no frontend. Mark its isolated asset as
    // present so the launcher does not invoke a repository build from TEMP.
    await fs.mkdir(path.join(directory, '.web'));
    await fs.writeFile(path.join(directory, '.web', 'camera-shell.js'), '');
    await fs.writeFile(
      path.join(directory, 'server.mjs'),
      `
      import { createServer } from 'node:http';
      import { existsSync, writeFileSync } from 'node:fs';
      const started = existsSync('node-started');
      writeFileSync('node-started', String(process.pid));
      const server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ service: 'camera-hub', pid: process.pid, recovered: started }));
      });
      server.listen(Number(process.env.CAMERA_HUB_PORT), '127.0.0.1');
      const deadline = Date.now() + (started ? 120000 : 2800);
      setInterval(() => {
        if (existsSync('test-done') || Date.now() >= deadline) process.exit(0);
      }, 150).unref();
    `,
    );
    const engine = await fetch('http://127.0.0.1:38736/api', { signal: AbortSignal.timeout(4000) });
    assert.ok(engine.ok, 'The isolated watchdog test uses the running local go2rtc');
    watcher = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-Watch', '-NoBrowser', '-CamerasOnly'],
      {
        cwd: directory,
        env: { ...process.env, CAMERA_HUB_PORT: String(port) },
        windowsHide: true,
        stdio: 'ignore',
      },
    );
    let launchError;
    watcher.on('error', error => {
      launchError = error;
    });
    const deadline = performance.now() + 80000;
    let first;
    let recovered;
    while (!recovered && performance.now() < deadline) {
      if (launchError) throw launchError;
      assert.equal(watcher.exitCode, null, 'The isolated watcher must stay running');
      const status = await fetch('http://127.0.0.1:' + port + '/health/live', { signal: AbortSignal.timeout(800) })
        .then(response => response.json())
        .catch(() => null);
      if (status?.recovered) recovered = status.pid;
      else if (status) first = status.pid;
      if (!recovered) await delay(400);
    }
    assert.ok(first && recovered && first !== recovered, 'The watcher did not restart its Node process');
    console.log('The isolated watchdog recovered its Node service after a controlled exit');
  } finally {
    if (watcher?.pid && watcher.exitCode === null) {
      const exit = once(watcher, 'exit');
      watcher.kill();
      await exit;
    }
    await fs.writeFile(path.join(directory, 'test-done'), '');
    await delay(500);
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), temporary);
    assert.ok(path.basename(resolved).startsWith('camera-watchdog-test-'));
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
