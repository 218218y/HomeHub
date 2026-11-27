import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const setup = process.argv[2];

test('self-contained Windows installer, silent launcher and uninstall', { timeout: 180000 }, async t => {
  assert.ok(setup, 'Pass the self-contained Setup executable');
  const scratch = fileURLToPath(new URL('../.test-state/', import.meta.url));
  await fs.mkdir(scratch, { recursive: true });
  const root = await fs.mkdtemp(join(scratch, 'setup-'));
  const install = join(root, 'install');
  const data = join(root, 'data');
  const env = { ...process.env, HOMEHUB_INSTALL: install, HOMEHUB_DATA: data };
  const options = { env, windowsHide: true, cwd: root, timeout: 130000 };
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  await fs.mkdir(data);
  const marker = join(data, 'homehub.json');
  await fs.writeFile(marker, JSON.stringify({ ports: { hub: port } }));
  let installed = false;
  t.after(async () => {
    if (installed) await run(setup, ['--uninstall', '--quiet'], options).catch(() => {});
  });
  const operate = async (...args) => {
    try { await run(setup, args, options); }
    catch (error) {
      const detail = await fs.readFile(join(data, 'setup-error.log'), 'utf8').catch(() => '');
      throw new Error(error.message + detail, { cause: error });
    }
  };
  installed = true;
  await operate('--quiet', '--components=');
  await run(join(install, 'HomeHub.exe'), ['--check'], options);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/')).status, 200);
  await operate('--uninstall', '--quiet');
  installed = false;
  await assert.rejects(fs.access(install), { code: 'ENOENT' });
  assert.equal(JSON.parse(await fs.readFile(marker)).ports.hub, port);
});
