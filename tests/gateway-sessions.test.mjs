// Accounts, remembered devices and the sessions that they open.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gatewayAccess, sessionAge, sessionCookie } from '../platform/gateway-access.mts';
import { deviceName } from '../platform/gateway-device.mts';
import { testWorkspace } from './workspace.mjs';

test('Remembered login survives gateway process recreation without storing bearer or access key; logout and rotation revoke it durably', async t => {
  const dir = await testWorkspace(t, 'remembered');
  assert.equal(sessionAge(true), 365 * 86400);
  assert.equal(sessionAge(false), 8 * 3600);
  const binding = 'gateway-test-config',
    peer = '127.0.0.1';
  const req = token => ({ headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: peer } });
  let access = await gatewayAccess(dir);
  const account = await access.update('set', 'household', 'control', 'camera,dreame');
  const token = await access.login(account.name, account.accessKey, peer, binding, true);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const temporary = await access.login(account.name, account.accessKey, peer, binding, false);
  const saved = await fs.readFile(join(dir, 'lan-accounts.json'), 'utf8');
  assert.ok(!saved.includes(token) && !saved.includes(temporary) && !saved.includes(account.accessKey));
  assert.equal(JSON.parse(saved).sessions.length, 1);
  assert.ok(JSON.parse(saved).sessions[0].expires - Date.now() > 364 * 86400000);
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(token), binding).account.name, 'household');
  assert.equal(access.current(req(temporary), binding), null);
  assert.equal(access.current(req(token), 'other-config'), null);
  assert.equal(access.current({ ...req(token), socket: { remoteAddress: '127.0.0.2' } }, binding), null);
  assert.equal(
    access.current(
      { ...req(token), headers: { cookie: '__Host-homehub-lan=' + token + '; __Host-homehub-lan=' + token } },
      binding,
    ),
    null,
  );
  const granted = await access.update('grant', 'household', 'aircare');
  assert.deepEqual(granted.apps, ['camera', 'dreame', 'aircare']);
  assert.equal(granted.accessKey, undefined);
  assert.ok(access.current(req(token), binding).account.apps.includes('aircare'));
  assert.ok(await access.login(account.name, account.accessKey, peer, binding, false));
  await access.end(access.current(req(token), binding).id);
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(token), binding), null);
  const old = await access.login(account.name, account.accessKey, peer, binding, true);
  const rotated = await access.update('set', 'household', 'view', 'aircare');
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(old), binding), null);
  assert.equal(await access.login(account.name, account.accessKey, peer, binding, true), null);
  const fresh = await access.login(rotated.name, rotated.accessKey, peer, binding, true);
  await access.update('revoke', 'household');
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(access.current(req(fresh), binding), null);
  access.shutdown();
});

test('Long expiry re-arms the timer and revokes active streams only at the deadline', async t => {
  const dir = await testWorkspace(t, 'long-expiry');
  const access = await gatewayAccess(dir);
  const account = await access.update('set', 'household', 'control', 'camera');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-01T00:00:00Z') });
  try {
    const token = await access.login(account.name, account.accessKey, '127.0.0.1', 'binding', true);
    const req = { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: '127.0.0.1' } };
    const session = access.current(req, 'binding');
    assert.ok(session);
    let closed = 0;
    assert.equal(
      access.track(session, { once() {} }, () => closed++),
      true,
    );
    t.mock.timers.tick(0x7fffffff);
    assert.ok(access.current(req, 'binding'));
    assert.equal(closed, 0);
    t.mock.timers.tick(365 * 86400000 - 0x7fffffff - 1);
    assert.ok(access.current(req, 'binding'));
    t.mock.timers.tick(1);
    assert.equal(access.current(req, 'binding'), null);
    assert.equal(closed, 1);
  } finally {
    access.shutdown();
    t.mock.timers.reset();
  }
});

test('A remembered device that is used never has to sign in again, and an unused one does after a year', async t => {
  const dir = await testWorkspace(t, 'lasting-login');
  const day = 86400000;
  const userAgent = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36';
  const file = join(dir, 'lan-accounts.json');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-01T00:00:00Z') });
  let access = await gatewayAccess(dir);
  try {
    const account = await access.update('set', 'household', 'control', 'camera');
    const login = remember =>
      access.login(account.name, account.accessKey, '100.80.1.21', 'remote', remember, undefined, userAgent);
    const request = token => ({
      headers: { cookie: '__Host-homehub-lan=' + token, 'user-agent': userAgent },
      socket: { remoteAddress: '100.80.1.21' },
    });
    const visit = token => {
      const session = access.current(request(token), 'remote');
      return session && { renewed: access.renew(request(token), session.id) };
    };
    // A session of the previous version: thirty days from its login, and nothing about the device.
    const token = await login(true);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    const { id, name, peer, binding } = stored.sessions[0];
    stored.sessions = [{ id, name, peer, binding, expires: Date.now() + 13 * day, remember: true }];
    access.shutdown();
    await fs.writeFile(file, JSON.stringify(stored));
    access = await gatewayAccess(dir);
    assert.deepEqual(
      access.devices([]).map(({ device, signedInAt, lastUsedAt }) => [device, signedInAt, lastUsedAt]),
      [[null, null, null]],
    );
    const cookie = visit(token).renewed;
    assert.equal(cookie, sessionCookie(token, 365 * 86400), 'the same token, for a full year again');
    assert.equal(visit(token).renewed, null, 'once a day at most');
    // Two years of use every other week, with a restart of the service each time.
    for (let elapsed = 0; elapsed < 730; elapsed += 14) {
      t.mock.timers.tick(14 * day);
      assert.ok(visit(token).renewed, 'day ' + elapsed);
      // Requests queue behind the renewal's write.
      await access.end(undefined);
      access.shutdown();
      access = await gatewayAccess(dir);
    }
    const [known] = access.devices([{ binding: 'remote', path: 'remote' }]);
    assert.deepEqual(
      [known.device, known.path, known.address, known.remembered, known.lastUsedAt],
      ['Chrome · Android', 'remote', '100.80.1.21', true, new Date().toISOString()],
    );
    const temporary = await login(false);
    t.mock.timers.tick(7 * 3600000);
    assert.equal(visit(temporary).renewed, null, 'a temporary login keeps its fixed end');
    t.mock.timers.tick(3600000);
    assert.equal(visit(temporary), null);
    t.mock.timers.tick(365 * day);
    assert.equal(visit(token), null, 'unused for a year');
  } finally {
    access.shutdown();
    t.mock.timers.reset();
  }
});

test('One device is removed from the home computer without touching the others', async t => {
  const dir = await testWorkspace(t, 'remove-device');
  let access = await gatewayAccess(dir);
  t.after(() => access.shutdown());
  const account = await access.update('set', 'household', 'control', 'camera');
  const login = (peer, remember = true) => access.login(account.name, account.accessKey, peer, 'remote', remember);
  const session = (token, peer) =>
    access.current({ headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: peer } }, 'remote');
  const phone = await login('100.80.1.21');
  const tablet = await login('100.80.1.22');
  const entries = access.devices([{ binding: 'local', path: 'local' }]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].path, null, 'its listener is not configured any more');
  assert.ok(!JSON.stringify(entries).includes(phone) && !JSON.stringify(entries).includes(tablet));
  let closed = 0;
  access.track(session(phone, '100.80.1.21'), new EventEmitter(), () => closed++);
  access.track(session(tablet, '100.80.1.22'), new EventEmitter(), () => (closed += 10));
  const { id } = entries.find(entry => entry.address === '100.80.1.21');
  assert.deepEqual(await access.remove(id), { removed: id });
  assert.equal(closed, 1, 'its open video closes at once, the other device keeps its own');
  assert.equal(session(phone, '100.80.1.21'), null);
  await assert.rejects(access.remove(id), /LAN device not found/);
  access.shutdown();
  access = await gatewayAccess(dir);
  assert.equal(session(phone, '100.80.1.21'), null, 'still removed after a restart');
  assert.ok(session(tablet, '100.80.1.22'));
  // Browsers that lost their cookie leave sessions behind; they never lock a new device out.
  for (let index = 0; index < 127; index++) await login('100.80.1.23', false);
  assert.equal(access.devices([]).length, 128);
  await delay(5);
  assert.ok(session(tablet, '100.80.1.22'), 'the tablet is in use');
  assert.ok(await login('100.80.1.24'));
  assert.equal(access.devices([]).length, 128);
  assert.ok(session(tablet, '100.80.1.22'));
});

test('A device is named only by known words', () => {
  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 ';
  for (const [value, expected] of [
    [windows + 'Safari/537.36', 'Chrome · Windows'],
    [windows + 'Safari/537.36 Edg/143.0.0.0', 'Edge · Windows'],
    ['Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', 'Firefox · Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1', 'Safari · iOS'],
    ['<script>alert(1)</script>', null],
    [undefined, null],
  ])
    assert.equal(deviceName(value), expected);
});

test('Gateway reservations release on close and stale handles cannot reserve after restart', async t => {
  const dir = await testWorkspace(t, 'gateway-reservations');
  const access = await gatewayAccess(dir);
  try {
    const account = await access.update('set', 'household', 'control', 'camera');
    const token = await access.login(account.name, account.accessKey, '127.0.0.1', 'binding', true);
    const req = { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: '127.0.0.1' } };
    const session = access.current(req, 'binding');
    let closed = 0;
    const streams = Array.from({ length: 96 }, () => new EventEmitter());
    for (const stream of streams)
      assert.equal(
        access.track(session, stream, () => closed++),
        true,
      );
    assert.equal(
      access.track(session, new EventEmitter(), () => closed++),
      false,
    );
    streams[0].emit('close');
    const replacement = new EventEmitter();
    assert.equal(
      access.track(session, replacement, () => closed++),
      true,
    );
    access.shutdown();
    assert.equal(closed, 96);
    assert.equal(
      access.track(session, new EventEmitter(), () => closed++),
      false,
    );
    const fresh = access.current(req, 'binding');
    assert.ok(fresh);
    assert.equal(
      access.track(fresh, { destroyed: true }, () => closed++),
      false,
    );
    assert.equal(
      access.track(fresh, new EventEmitter(), () => closed++),
      true,
    );
    access.shutdown();
    assert.equal(closed, 97);
  } finally {
    access.shutdown();
  }
});

test('Expired remembered sessions are not restored and legacy accounts retain their exact permissions', async t => {
  const dir = await testWorkspace(t, 'remembered-expiry');
  const access = await gatewayAccess(dir);
  const account = await access.update('set', 'legacy', 'view', 'camera,dreame,climate,lighting,switcher');
  const file = join(dir, 'lan-accounts.json');
  const legacy = JSON.parse(await fs.readFile(file, 'utf8'));
  delete legacy.sessions;
  await fs.writeFile(file, JSON.stringify(legacy));
  const loaded = await gatewayAccess(dir);
  assert.equal(loaded.update('list')[0].apps.includes('aircare'), false);
  const token = await loaded.login(account.name, account.accessKey, '127.0.0.1', 'binding', true);
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  data.sessions[0].expires = Date.now() - 1;
  await fs.writeFile(file, JSON.stringify(data));
  loaded.shutdown();
  const restarted = await gatewayAccess(dir);
  assert.equal(
    restarted.current(
      { headers: { cookie: '__Host-homehub-lan=' + token }, socket: { remoteAddress: '127.0.0.1' } },
      'binding',
    ),
    null,
  );
  restarted.shutdown();
});
