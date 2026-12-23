import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { connectLightingWorker } from '../../platform/cluster/lighting-wire.mts';

const target = { deviceId: randomUUID(), vendorRef: '0x23', address: '192.168.0.112' };
const plan = { occurrenceUtc: '2026-01-01T10:00:00.000001Z', power: true, deviceRevision: 7, definitionRevision: 12 };
const credentials = {
  origin: 'https://abcdefghijklmnopqrst.supabase.co',
  home: randomUUID(),
  node: randomUUID(),
  publishableKey: 'sb_publishable_fixture',
  accessToken: 'fixture',
};
function launch(code) {
  return spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
}
function fixture(replyCode) {
  return connectLightingWorker(
    launch(`
    process.stdout.write('{"state":"ready"}\\r\\n');
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const request = JSON.parse(line);
      ${replyCode}
    });
  `),
  );
}

test('Lighting worker refuses an unterminated ready frame even if its JSON is valid', async () => {
  await assert.rejects(async () => {
    const worker = await connectLightingWorker(launch(`process.stdout.write('{"state":"ready"}')`));
    await worker.close();
  }, /Lighting worker was unavailable/);
});

test('Lighting worker rejects invalid UTF-8 and does not reuse the failed child', async () => {
  const worker = await fixture(
    `process.stdout.write(Buffer.concat([Buffer.from('{"mainPower":true,"'), Buffer.from([0xff]), Buffer.from('":0}\\n')]));`,
  );
  try {
    await assert.rejects(worker.inspect(target));
    assert.equal(worker.active, false);
  } finally {
    await worker.close();
  }
});

test(
  'Lighting worker accepts fragmented CRLF replies but discards oversized frames before newline',
  { timeout: 5000 },
  async () => {
    const worker = await fixture(`
    if (!request.plan) {
      process.stdout.write('{"main');
      setImmediate(() => process.stdout.write('Power":false}\\r\\n'));
    } else { process.stdout.write(' '.repeat(4097)); }
  `);
    try {
      assert.equal(await worker.inspect(target), false);
      // The child does not send a newline. A bounded parser rejects immediately,
      // rather than waiting for the ordinary 25-second exchange timeout.
      await assert.rejects(worker.dispatch(target, credentials, plan), /Lighting worker was unavailable/);
      assert.equal(worker.active, false);
    } finally {
      await worker.close();
    }
  },
);

test('Lighting worker requires a receipt for the exact dispatched occurrence including microseconds', async () => {
  const worker = await fixture(`process.stdout.write(JSON.stringify({ outcome:'verified', evidence:'observedExpected',
    occurrenceUtc:'2026-01-01T10:00:00.000002Z', timingsMs:{preflight:1,claim:1,begin:1,wire:1,finish:1} })+'\\n');`);
  try {
    await assert.rejects(worker.dispatch(target, credentials, plan), /Invalid Lighting execution result/);
    assert.equal(worker.active, false);
  } finally {
    await worker.close();
  }
});

test('Lighting worker preserves valid unavailable and claim responses without recycling the process', async () => {
  const worker =
    await fixture(`process.stdout.write(JSON.stringify(request.plan ? {outcome:'notClaimed',occurrenceUtc:null,evidence:'noClaim',
    timingsMs:{preflight:1,claim:1,begin:null,wire:null,finish:null}} : {state:'unavailable'})+'\\n');`);
  try {
    await assert.rejects(worker.inspect(target), /Lighting target or coordinator was unavailable/);
    assert.equal(worker.active, true);
    assert.equal((await worker.dispatch(target, credentials, plan)).outcome, 'notClaimed');
    assert.equal(worker.active, true);
  } finally {
    await worker.close();
  }
});
