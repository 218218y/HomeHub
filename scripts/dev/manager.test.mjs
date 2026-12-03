import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { components, root } from './config.mjs';

const run = promisify(execFile);
const args = [...(process.versions.node.startsWith('22.') ? ['--experimental-strip-types'] : []), 'scripts/dev/main.mjs'];
const options = { cwd: root, windowsHide: true, timeout: 15000 };
const cli = (...extra) => run(process.execPath, [...args, ...extra], options);
const status = async () => JSON.parse((await cli('status', '--json')).stdout);
const waitForExit = child => new Promise((resolve, reject) => {
  child.once('exit', (code, signal) => resolve({ code, signal }));
  child.once('error', reject);
});
function start(...extra) {
  const child = spawn(process.execPath, [...args, ...extra], { ...options, timeout: undefined, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  return { child, exit: waitForExit(child), log: () => log };
}
async function getPort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { port: listener.address().port, close: () => new Promise(resolve => listener.close(resolve)) };
}
async function ready(manager) {
  for (let i = 0; i < 45; i++) {
    const result = await status();
    if (result.phase === 'ready') {
      assert.equal(result.pid, manager.child.pid);
      return result;
    }
    assert.equal(manager.child.exitCode, null, manager.log());
    await delay(100);
  }
  assert.fail(manager.log());
}

test('Manager excludes duplicate launches and reports only its own listeners', { timeout: 65000 }, async t => {
  assert.equal((await status()).phase, 'stopped');
  const probe = await getPort();
  const offset = String(probe.port - components.hub.port);
  await probe.close();
  const manager = start('hub', '--port-offset', offset, '--no-browser');
  t.after(async () => {
    if (manager.child.exitCode === null && manager.child.signalCode === null) {
      manager.child.kill();
      await manager.exit;
    }
  });
  const running = await ready(manager);
  await assert.rejects(cli('hub', '--no-browser'), /already owns this workspace/);
  assert.equal((await status()).sessionId, running.sessionId);
  assert.equal((await fetch(running.components[0].url)).status, 200);
  assert.equal((await fetch(running.components[0].url + '__homehub_dev/status')).headers.get('content-type')?.includes('application/json'), false);
  assert.match((await cli('stop')).stdout, /DEV stopped/);
  assert.equal((await manager.exit).code, 0, manager.log());
  assert.equal((await status()).phase, 'stopped');
  await assert.rejects(fetch(running.components[0].url));
});

test('A port collision leaves the existing listener untouched and releases the manager', { timeout: 45000 }, async t => {
  const probe = await getPort();
  t.after(() => probe.close());
  const offset = String(probe.port - components.hub.port);
  const manager = start('hub', '--port-offset', offset, '--no-browser');
  assert.equal((await manager.exit).code, 1);
  assert.match(manager.log(), /already in use/);
  assert.equal((await status()).phase, 'stopped');
});

test('Recover clears a disconnected session without signalling arbitrary processes', { timeout: 45000 }, async t => {
  const probe = await getPort();
  const offset = String(probe.port - components.hub.port);
  await probe.close();
  const manager = start('hub', '--port-offset', offset, '--no-browser');
  t.after(async () => {
    if (manager.child.exitCode === null && manager.child.signalCode === null) {
      manager.child.kill();
      await manager.exit;
    }
  });
  const session = await ready(manager);
  await assert.rejects(cli('recover'), /already owns this workspace/);
  manager.child.kill();
  await manager.exit;
  await assert.rejects(fetch(session.components[0].url));
  assert.equal((await status()).phase, 'stopped');
  assert.match((await cli('recover')).stdout, /cleared stale/);
  assert.equal((await status()).phase, 'stopped');
});
