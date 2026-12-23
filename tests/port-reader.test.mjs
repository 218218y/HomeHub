import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PortReader } from '../platform/port-reader.mts';

// Use a real child and real pipes; distinguish process launches from requests.
const helper = `
  const fs = require('node:fs');
  const log = process.argv[1];
  const mode = process.argv[2];
  const first = !fs.existsSync(log);
  fs.appendFileSync(log, 'start\\n');
  let port = 10000;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    if (!/^ports [a-f0-9]{32}$/.test(line)) process.exit(2);
    const prefix = line.slice(6) + ' ';
    fs.appendFileSync(log, 'request\\n');
    if (first && mode === 'timeout') return;
    if (first && mode === 'exit') process.exit(3);
    if (first && mode === 'invalid') return console.log(prefix + '[{}]');
    if (first && mode === 'stale') return console.log('0'.repeat(32) + ' []');
    const row = prefix + JSON.stringify([{ protocol: 'TCP', pid: process.pid, port: ++port, loopback: true }]);
    // Exercise framing across multiple chunks, including Windows CRLF.
    process.stdout.write(row.slice(0, 9));
    setTimeout(() => process.stdout.write(row.slice(9) + '\\r\\n'), 10);
  });
`;

async function readerFixture(t, mode = 'normal', timeout = 5000) {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-port-reader-'));
  const log = join(folder, 'requests');
  const reader = new PortReader(process.execPath, ['-e', helper, log, mode], timeout);
  t.after(async () => {
    reader.close();
    await rm(folder, { recursive: true, force: true });
  });
  return { reader, log: async () => (await readFile(log, 'utf8')).trim().split('\n') };
}

test('port reader reuses one idle helper, coalesces concurrent reads and never caches completed ownership', async t => {
  const { reader, log } = await readerFixture(t);
  const first = reader.read();
  assert.equal(reader.read(), first);
  const [a] = await first;
  const [b] = await reader.read();
  assert.equal(a.pid, b.pid);
  assert.equal(b.port, a.port + 1);
  assert.deepEqual(await log(), ['start', 'request', 'request']);
  reader.close();
  await assert.rejects(reader.read(), /closed/);
});

test('port reader rejects broken exchanges and recovers with a new child, never old ownership', async t => {
  for (const mode of ['invalid', 'stale', 'exit', 'timeout']) {
    await t.test(mode, async t => {
      const { reader, log } = await readerFixture(t, mode, mode === 'timeout' ? 1000 : 5000);
      const failed = reader.read();
      assert.equal(reader.read(), failed);
      await assert.rejects(failed, /port ownership/i);
      const [fresh] = await reader.read();
      assert.equal(fresh.port, 10001);
      assert.deepEqual(await log(), ['start', 'request', 'start', 'request']);
    });
  }
});

test('port reader shuts down a pending request and refuses further requests', async t => {
  const { reader } = await readerFixture(t, 'timeout');
  const pending = reader.read();
  reader.close();
  await assert.rejects(pending, /closed/);
  await assert.rejects(reader.read(), /closed/);
});
