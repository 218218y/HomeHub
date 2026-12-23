import assert from 'node:assert/strict';
import test from 'node:test';
import { conflictLines, createAddressConflicts } from '../address-conflicts.mjs';

const report = (host, other) => JSON.stringify({ addressConflict: { host, other } }) + '\n';

test('a reported conflict is kept once per address and expires when it stops recurring', () => {
  let time = 1000;
  const conflicts = createAddressConflicts({ now: () => time });
  const read = conflictLines(conflicts);
  read(Buffer.from(report('192.168.1.3', '7c:b8:e6:00:00:02')));
  time += 60000;
  read(Buffer.from(report('192.168.1.3', '7c:b8:e6:00:00:02')));
  assert.deepEqual(conflicts.list(), [
    { host: '192.168.1.3', other: '7c:b8:e6:00:00:02', at: new Date(61000).toISOString() },
  ]);
  time += 60 * 60 * 1000 + 1;
  assert.deepEqual(conflicts.list(), []);
});

test('a report split between reads is found among other diagnostics', () => {
  const conflicts = createAddressConflicts();
  const read = conflictLines(conflicts);
  const text = 'other output\n' + report('192.168.1.3', '7c:b8:e6:00:00:02') + '{"error":"transport"}\n';
  for (const letter of text) read(Buffer.from(letter));
  assert.equal(conflicts.list().length, 1);
});

test('malformed or foreign values never reach the health report', () => {
  const conflicts = createAddressConflicts();
  const read = conflictLines(conflicts);
  for (const [host, other] of [
    ['camera.example', '7c:b8:e6:00:00:02'],
    ['192.168.1.3', '<script>'],
    ['192.168.1.3', undefined],
    [undefined, '7c:b8:e6:00:00:02'],
  ]) {
    read(Buffer.from(report(host, other)));
  }
  read(Buffer.from('{"addressConflict":null}\n{"addressConflict"\n'));
  assert.deepEqual(conflicts.list(), []);
});

test('the number of remembered addresses is bounded', () => {
  const conflicts = createAddressConflicts({ capacity: 2 });
  for (const last of [1, 2, 3]) conflicts.note({ host: '192.168.1.' + last, other: '7c:b8:e6:00:00:02' });
  assert.deepEqual(
    conflicts.list().map(({ host }) => host),
    ['192.168.1.2', '192.168.1.3'],
  );
});
