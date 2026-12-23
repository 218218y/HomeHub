import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planAddresses } from '../../../scripts/Sync-CameraAddresses.mts';

const source = (host, lens = '0', did = 'fixture') => ({
  did,
  model: 'mxiang.camera.c500os',
  host,
  lens,
  singleSource: true,
});
const current = { main: source('192.168.10.30'), second: source('192.168.10.30', '1') };
const reference = { other: source('192.168.10.86'), 'other lens': source('192.168.10.86', '1') };
const yaml =
  'xiaomi:\r\n  account: token\r\nstreams:\r\n  # example xiaomi://account:sg@192.168.10.30?did=fixture&model=mxiang.camera.c500os\r\n  main:\r\n    - "xiaomi://account:sg@192.168.10.30?did=fixture&model=mxiang.camera.c500os&subtype=sd"\r\n  second: \'xiaomi://account:sg@192.168.10.30?did=fixture&model=mxiang.camera.c500os&channel=2\' # lens\r\n';

test('matches both lenses by identity, preserving names, parameters, token, comments and line endings', () => {
  const plan = planAddresses(yaml, current, reference);
  assert.equal(plan.changes.length, 2);
  assert.deepEqual(plan.expected, { main: reference.other, second: reference['other lens'] });
  assert.equal(
    plan.result,
    yaml.replace(/(@192\.168\.10\.)30(?=\?did=fixture.*(?:subtype=sd|channel=2))/g, (_, prefix) => prefix + '86'),
  );
});
test('rejects missing lenses, duplicated identities and conflicting host allocations', () => {
  assert.throws(() => planAddresses(yaml, current, { main: reference.other }), /inventories differ/);
  assert.throws(() => planAddresses(yaml, current, { main: reference.other, second: reference.other }), /Duplicate/);
  assert.throws(
    () => planAddresses(yaml, current, { ...reference, second: source('192.168.10.87', '1') }),
    /Different addresses|Duplicate/,
  );
  assert.throws(
    () =>
      planAddresses(
        yaml,
        { ...current, extra: source('192.168.10.40', '0', 'other') },
        { ...reference, extra: source('192.168.10.86', '0', 'other') },
      ),
    /share a reference IP/,
  );
});
test('a repeated address sync is a no-op on the YAML', () => {
  const first = planAddresses(yaml, current, reference);
  const second = planAddresses(first.result, first.expected, reference);
  assert.equal(second.result, first.result);
  assert.equal(second.changes.length, 0);
});
test('initializes only the exact empty HomeHub default, not an unrecognized populated YAML', () => {
  const plan = planAddresses('streams: {}\n', {}, reference, yaml);
  assert.equal(plan.initialize, true);
  assert.equal(plan.result, yaml);
  assert.equal(plan.changes.length, 2);
  assert.throws(
    () => planAddresses('streams: { existing: "rtsp://example.test" }\n', {}, reference, yaml),
    /inventories differ/,
  );
});
test('does not modify an identical URL in unrelated YAML sections', () => {
  const outside = 'other:\n  source: "xiaomi://account:sg@192.168.10.30?did=fixture&model=mxiang.camera.c500os"\n';
  const plan = planAddresses(outside + yaml + outside, current, reference);
  assert.ok(plan.result.startsWith(outside));
  assert.ok(plan.result.endsWith(outside));
});
