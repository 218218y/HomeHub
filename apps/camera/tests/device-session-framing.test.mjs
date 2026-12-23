import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { workerCleanupMs, nativeReleaseMs } from '../device-protocol.mts';
import { connectDeviceSession } from '../device-session.mjs';

function packet(kind, id, data) {
  const header = Buffer.alloc(9);
  header[0] = kind.charCodeAt(0);
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(data.length, 5);
  return Buffer.concat([header, data]);
}
function decode(chunks, receive) {
  return connectDeviceSession({ stdout: chunks }, receive).drained;
}

test('worker pipe preserves zero-length messages and fragmented media in wire order', async () => {
  const media = Buffer.alloc(4 * 1024 * 1024);
  for (let i = 0; i < media.length; i++) media[i] = i % 251;
  const bytes = Buffer.concat([
    packet('F', 17, Buffer.from('format')),
    packet('M', 17, media),
    packet('X', 17, Buffer.alloc(0)),
    packet('R', 0, Buffer.alloc(0)),
  ]);
  async function* pieces() {
    for (let offset = 0; offset < bytes.length;) {
      const length = offset < 24 ? 1 : 997;
      yield bytes.subarray(offset, offset + length);
      offset += length;
    }
  }
  const got = [];
  await decode(pieces(), async (kind, id, data) => {
    await Promise.resolve();
    got.push([kind, id, data]);
  });
  assert.deepEqual(got, [
    ['F', 17, Buffer.from('format')],
    ['M', 17, media],
    ['X', 17, Buffer.alloc(0)],
    ['R', 0, Buffer.alloc(0)],
  ]);
});

test('worker pipe rejects oversized and truncated packets without publishing partial data', async () => {
  const large = Buffer.alloc(9);
  large[0] = 77;
  large.writeUInt32BE(4 * 1024 * 1024 + 1, 5);
  const valid = packet('M', 9, Buffer.from('payload'));
  for (const chunks of [
    [large],
    [valid.subarray(0, 8)],
    [valid.subarray(0, 9)],
    [valid.subarray(0, 13)],
    [valid.subarray(0, 9), valid.subarray(9, 15)],
  ]) {
    await assert.rejects(
      decode(chunks, () => assert.fail('incomplete payload published')),
      /cameraUnavailable/,
    );
  }
});

test('worker pipe awaits consumer backpressure before delivering the next packet', async () => {
  const gate = Promise.withResolvers();
  const got = [];
  const drained = decode([Buffer.concat([packet('F', 1, Buffer.alloc(0)), packet('X', 1, Buffer.alloc(0))])], kind => {
    got.push(kind);
    if (kind === 'F') return gate.promise;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(got, ['F']);
  gate.resolve();
  await drained;
  assert.deepEqual(got, ['F', 'X']);
});

test('native shutdown allows all graceful close phases and still kills a stuck worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  function fixture() {
    const worker = new EventEmitter();
    worker.stdout = [];
    worker.ended = 0;
    worker.killed = 0;
    worker.stdin = {
      end() {
        worker.ended++;
      },
    };
    worker.kill = () => worker.killed++;
    return worker;
  }
  assert.ok(workerCleanupMs > 350 + 450 + 1000);
  assert.ok(nativeReleaseMs > workerCleanupMs);
  const normal = fixture();
  const pipe = connectDeviceSession(normal, () => {});
  pipe.stop();
  assert.equal(normal.ended, 1);
  t.mock.timers.tick(1800);
  assert.equal(normal.killed, 0);
  normal.emit('close');
  t.mock.timers.tick(workerCleanupMs);
  assert.equal(normal.killed, 0);
  const stuck = fixture();
  connectDeviceSession(stuck, () => {}).stop();
  t.mock.timers.tick(workerCleanupMs);
  assert.equal(stuck.killed, 1);
});
