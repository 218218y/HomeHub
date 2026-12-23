import assert from 'node:assert/strict';
import test from 'node:test';
import { liveNetworkCheck } from '../live-network.mjs';
import { mseFailureReason } from '../public/mse-player.js';

const stream = url => ({ producers: [{ url }] });
const direct = { DestinationPrefix: '192.168.10.0/24', InterfaceIndex: 21, NextHop: '0.0.0.0', Metric: 291 };
const network = (category, ...routes) => ({
  routes: [direct, ...routes],
  profiles: [{ InterfaceIndex: 21, Category: category }],
});

test('live diagnostics only probe single Xiaomi producers on private IPv4 addresses', async () => {
  let calls = 0;
  const check = liveNetworkCheck(async () => {
    calls++;
    return network('Public');
  });
  for (const source of [
    null,
    stream('xiaomi://camera.invalid'),
    stream('rtsp://192.168.10.11:554'),
    stream('xiaomi://127.0.0.1'),
    stream('xiaomi://203.0.113.1'),
    { producers: [{ url: 'xiaomi://192.168.10.11' }, { url: 'xiaomi://192.168.10.12' }] },
  ]) {
    assert.equal(await check(source), null);
  }
  assert.equal(calls, 0);
  assert.equal(await check(stream('xiaomi://account@192.168.10.11?did=1234')), 'publicCameraNetwork');
  assert.equal(calls, 1);
});

test('checks for both lenses share one probe and recover when the Windows profile changes', async () => {
  let time = 0;
  let category = 'Public';
  let calls = 0;
  const check = liveNetworkCheck(
    async () => {
      calls++;
      return network(category);
    },
    () => time,
  );
  const a = stream('xiaomi://192.168.10.11?channel=1');
  const b = stream('xiaomi://192.168.10.11?channel=2');
  assert.deepEqual(await Promise.all([check(a), check(b), check(stream('xiaomi://192.168.10.12'))]), [
    'publicCameraNetwork',
    'publicCameraNetwork',
    'publicCameraNetwork',
  ]);
  assert.equal(calls, 1);
  time = 15000;
  category = 'Private';
  assert.equal(await check(b), null);
  assert.equal(calls, 2);
  const unavailable = liveNetworkCheck(async () => {
    throw new Error('Cannot query Windows');
  });
  assert.equal(await unavailable(a), null);
});

test('an indirect or ambiguous best route does not produce a public-network warning', async () => {
  const camera = stream('xiaomi://192.168.10.11');
  const indirect = { ...direct, DestinationPrefix: '192.168.10.11/32', NextHop: '192.168.10.1', Metric: 400 };
  assert.equal(await liveNetworkCheck(async () => network('Public', indirect))(camera), null);
  assert.equal(await liveNetworkCheck(async () => network('Public', { ...direct, InterfaceIndex: 24 }))(camera), null);
  assert.equal(
    await liveNetworkCheck(async () => network('Public', { ...direct, InterfaceIndex: 24, Metric: 500 }))(camera),
    'publicCameraNetwork',
  );
});

test('MSE distinguishes a producer UDP timeout from unsupported formats and general failures', () => {
  assert.equal(mseFailureReason('streams: miss: read udp [::]:55411: i/o timeout'), 'transport');
  assert.equal(mseFailureReason('streams: write udp 192.168.10.11:32100: network unreachable'), 'transport');
  assert.equal(mseFailureReason('mse: streams: miss: i/o timeout'), 'transport');
  assert.equal(mseFailureReason('mse: streams: i/o timeout'), 'transport');
  assert.equal(mseFailureReason('unsupported audio codec'), 'format');
  assert.equal(mseFailureReason('mse: streams: 401 Unauthorized'), 'engineAuthorization');
  assert.equal(mseFailureReason('mse: streams: miss: 401 Unauthorized'), 'engineAuthorization');
  assert.equal(mseFailureReason('mse: streams: xiaomi: missing serviceToken'), 'engineAuthorization');
  assert.equal(mseFailureReason('mse: streams: xiaomi: missing userId or passToken'), 'engineAuthorization');
  assert.equal(mseFailureReason('mse: streams: xiaomi: missing ssecurity'), 'engineAuthorization');
  assert.equal(mseFailureReason('mse: streams: xiaomi: missing video'), undefined);
  assert.equal(mseFailureReason('mse: streams: 403 Forbidden'), undefined);
  assert.equal(mseFailureReason('gateway unavailable'), undefined);
  assert.equal(mseFailureReason(null), undefined);
  assert.equal(mseFailureReason('read tcp 127.0.0.1:4000: connection reset'), 'transport');
  assert.equal(mseFailureReason('transport', true), 'transport');
  assert.equal(mseFailureReason('deviceAuthentication', true), 'deviceAuthentication');
  assert.equal(mseFailureReason('deviceAuthResponse', true), 'deviceAuthResponse');
  assert.equal(mseFailureReason('cameraBusy', true), 'cameraBusy');
  assert.equal(mseFailureReason('cameraInUse', true), 'cameraInUse');
  assert.equal(mseFailureReason('archiveInUse', true), 'archiveInUse');
  assert.equal(mseFailureReason('cameraUnavailable', true), 'cameraUnavailable');
  assert.equal(mseFailureReason('profileSignIn', true), 'profileSignIn');
  for (const issue of ['livePeerClosed', 'liveReadTimeout', 'liveReadEOF', 'liveReadFailed']) {
    assert.equal(mseFailureReason(issue, true), issue);
  }
  assert.equal(mseFailureReason('mse: streams: 401 Unauthorized', true), undefined);
});

test('a missing managed rule is reported for a private camera route and clears after approval', async () => {
  let now = 0;
  let managedRulePresent = false;
  const check = liveNetworkCheck(
    async () => ({ ...network('Private'), managedRulePresent }),
    () => now,
  );
  const camera = stream('xiaomi://192.168.10.11');
  assert.equal(await check(camera), 'missingCameraFirewallRule');
  assert.equal(await check(stream('xiaomi://192.168.50.11')), null);
  managedRulePresent = true;
  now += 15000;
  assert.equal(await check(camera), null);
});
