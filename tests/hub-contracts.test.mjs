import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  newOperationId,
  readClusterConfiguration,
  readDevices,
  readOperation,
  readStatus,
  removeDevice,
  submitOperation,
  operationResult,
  operationFailure,
} from '../hub/frontend/system-client.ts';
import { operations } from '../platform/operations.mts';
import { rpcServer } from '../platform/rpc.mts';
import { allowedWebCommand, maintenanceRequest } from '../platform/supervisor-policy.mts';
import { testWorkspace } from './workspace.mjs';
import { deviceClient, gatewayRefusal, jsonObject } from '../shared/ui/react/device-client.ts';

const id = 'a'.repeat(32);

test('session renewal only repeats a safe read after an authentication response', async t => {
  const methods = [];
  let renewals = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    methods.push(options.method);
    return renewals ? Response.json({ loaded: true }) : Response.json({}, { status: 401 });
  });
  const request = deviceClient(
    '/fixture',
    {},
    {
      renew: async () => {
        renewals++;
      },
    },
  );
  await assert.rejects(request('/value', jsonObject, 'POST', { on: true }));
  assert.equal(renewals, 0);
  assert.deepEqual(await request('/value', jsonObject), { loaded: true });
  assert.equal(renewals, 1);
  assert.deepEqual(methods, ['POST', 'GET', 'GET']);
});
const date = '2026-11-28T18:00:00Z';
const app = {
  id: 'camera',
  label: 'מצלמות',
  url: 'http://127.0.0.1:38737/cameras/',
  port: 38737,
  status: 'ready',
  active: { buildId: id, version: '1.0.0' },
  previous: null,
  desired: 'running',
  processId: 100,
  startedAt: date,
  checkedAt: date,
  reason: null,
  inMaintenance: false,
  recovery: null,
  dependency: { ready: true },
};

test('Hub accepts complete local status and rejects unsafe or incomplete status data', async t => {
  let item = app;
  let cluster;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ apiVersion: 1, apps: [item], cluster }));
  const signal = new AbortController().signal;
  assert.deepEqual((await readStatus(signal)).apps, [app]);
  for (const mode of ['standalone', 'shadow', 'replica']) {
    cluster = { mode, state: 'synced', name: 'Test PC', lastSync: date, writeReady: false };
    assert.deepEqual(await readStatus(signal), { apiVersion: 1, apps: [app], cluster });
  }
  cluster = { ...cluster, mode: 'unknown' };
  await assert.rejects(readStatus(signal), /אינה תקינה/);
  cluster = undefined;
  for (const invalid of [
    { ...app, url: 'javascript:alert(1)' },
    { ...app, checkedAt: 'yesterday' },
    { id: app.id, status: 'ready' },
  ]) {
    item = invalid;
    await assert.rejects(readStatus(signal), /אינה תקינה/);
  }
});

test('Hub reads the authorized shadow configuration and accepts its withdrawal', async t => {
  const view = {
    revisions: { catalog: 1, climate: 1, lighting: 0 },
    devices: [{ id: crypto.randomUUID(), adapter: 'climate', name: 'Test AC', room: '' }],
    climate: [{ id: crypto.randomUUID(), kind: 'group', name: 'Downstairs', enabled: null }],
    lighting: [],
  };
  let data = view;
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ apiVersion: 1, data }));
  const signal = new AbortController().signal;
  assert.deepEqual(await readClusterConfiguration(signal), view);
  assert.equal(request.mock.calls[0].arguments[0], '/api/v1/system/cluster/configuration');
  data = null;
  assert.equal(await readClusterConfiguration(signal), null);
  data = { ...view, lighting: view.climate };
  await assert.rejects(readClusterConfiguration(signal), /אינה תקינה/);
  assert.equal(allowedWebCommand('cluster-configuration'), true);
  for (const command of [
    'cluster-shadow',
    'cluster-pair',
    'cluster-observe',
    'cluster-sign-out',
    'cluster-pause',
    'cluster-resume',
    'cluster-owner',
  ]) {
    assert.equal(allowedWebCommand(command), false);
  }
});

test('Hub reads the signed-in devices and confirms the one it removed', async t => {
  const entry = {
    id,
    account: 'household',
    device: 'Chrome · Android',
    address: '100.80.1.21',
    path: 'remote',
    remembered: true,
    signedInAt: null,
    lastUsedAt: date,
    expiresAt: date,
  };
  let reply = { apiVersion: 1, devices: [entry] };
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  const signal = new AbortController().signal;
  assert.deepEqual(await readDevices(signal), [entry]);
  for (const invalid of [{ id: '../x' }, { path: 'other' }, { lastUsedAt: 'yesterday' }, { device: 5 }]) {
    reply = { apiVersion: 1, devices: [{ ...entry, ...invalid }] };
    await assert.rejects(readDevices(signal), /אינה תקינה/);
  }
  reply = { removed: id };
  await removeDevice(id);
  const [url, options] = request.mock.calls.at(-1).arguments;
  assert.equal(url, '/api/v1/system/devices/' + id + '/remove');
  assert.equal(options.method, 'POST');
  reply = { removed: 'b'.repeat(32) };
  await assert.rejects(removeDevice(id), /אינה תקינה/);
});

test('Hub validates operation identities and keeps terminal effects visible', async t => {
  const accepted = { id, action: 'restore', args: ['dreame'], status: 'queued', queuedAt: date };
  let reply = accepted;
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  assert.equal((await submitOperation('backups/' + id + '/dreame/restore', id)).id, id);
  assert.equal(request.mock.calls[0].arguments[1].method, 'POST');
  assert.equal(request.mock.calls[0].arguments[1].headers['Idempotency-Key'], id);
  const signal = new AbortController().signal;
  reply = {
    ...accepted,
    status: 'completed',
    result: { reauthenticate: ['dreame'], restartPending: ['dreame'], currentVersion: ['dreame'] },
  };
  assert.match(operationResult(await readOperation(id, signal)), /יש להתחבר מחדש/);
  assert.match(operationResult(reply), /הפעלת הרכיב עדיין ממתינה/);
  assert.match(operationResult(reply), /הנתונים שוחזרו לגרסה הפעילה/);
  assert.equal(request.mock.calls[1].arguments[0], '/api/v1/system/operations/' + id);
  reply = { ...reply, id: 'b'.repeat(32) };
  await assert.rejects(readOperation(id, signal), /אינה תקינה/);
});

test('hardened request identities are readable by both journals and rejected as new by the legacy clock', () => {
  const now = Date.parse(date);
  const id = newOperationId(now);
  assert.match(id, /^ff[a-f0-9]{30}$/);
  assert.equal(Number.parseInt(id.slice(2, 14), 16), now);
  assert.ok(Number.parseInt(id.slice(0, 12), 16) > now + 60_000);
});

test(
  'Hub keeps ordinary maintenance compatible and will not send a hardened retry through the legacy route',
  { timeout: 20000 },
  async t => {
    const directory = await testWorkspace(t, 'hub-operations');
    const pipe =
      process.platform === 'win32' ? '\\\\.\\pipe\\HomeHub-test-' + crypto.randomUUID() : join(directory, 'op.sock');
    const secret = 'test-web-token';
    let modern = false;
    let executions = 0;
    let legacyKeyed = 0;
    let responseUnavailable = false;
    let apps = [];
    const journal = await operations(directory, async () => ({ executed: ++executions }));
    const server = rpcServer('test-operator-token', secret, (command, args) => {
      if (command === 'status' && responseUnavailable) return undefined;
      if (command === 'status')
        return { apiVersion: 1, apps, ...(modern ? { operationClock: 1 } : { operationRequests: 1 }) };
      if (command === 'cluster-configuration') return { apiVersion: 1, data: null };
      if (command === 'lan-device') return args[0] === 'list' ? { apiVersion: 1, devices: [] } : { removed: args[1] };
      if (command === 'operations') return journal.get(args[0]);
      if (command === 'queue-operation-keyed') {
        legacyKeyed++;
        throw new Error('Unexpected legacy keyed dispatch');
      }
      if (command === 'queue-operation-clock' && !modern) throw new Error('Unavailable on the legacy Platform');
      const request = maintenanceRequest(args, command === 'queue-operation-clock');
      return journal.enqueue(request.action, request.args, request.requestId);
    });
    server.listen(pipe);
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const port = reserve.address().port;
    await new Promise(resolve => reserve.close(resolve));
    const child = spawn(process.execPath, [fileURLToPath(new URL('../hub/server.mts', import.meta.url))], {
      env: {
        ...process.env,
        HOMEHUB_PORT: String(port),
        HOMEHUB_WEB_TOKEN: secret,
        HOMEHUB_PIPE: pipe,
        HOMEHUB_PREFLIGHT: '',
        HOMEHUB_STOP_FILE: join(directory, 'stop'),
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    const closed = once(child, 'close');
    t.after(async () => {
      child.kill();
      await closed;
    });
    const origin = 'http://127.0.0.1:' + port;
    async function waitFor(check) {
      for (let i = 0; i < 75; i++) {
        if (await check()) return;
        await delay(100);
      }
      assert.fail('Hub operation did not reach its expected state');
    }
    await waitFor(() =>
      fetch(origin + '/health').then(
        reply => reply.ok,
        () => false,
      ),
    );
    const endpoint = origin + '/api/v1/system/apps';
    const entry = { id: 'camera', label: 'Camera', url: 'http://127.0.0.1:38731/cameras/' };
    apps = [{ ...entry, internal: 'not public' }];
    assert.deepEqual(await (await fetch(endpoint)).json(), { apiVersion: 1, apps: [entry] });
    apps = [{ ...entry, url: null }];
    assert.equal((await fetch(endpoint)).status, 503);
    apps = [];
    const cluster = origin + '/api/v1/system/cluster/configuration';
    const local = await fetch(cluster);
    assert.equal(local.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await local.json(), { apiVersion: 1, data: null });
    assert.equal((await fetch(cluster, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(cluster, { headers: { Origin: 'https://example.invalid' } })).status, 403);
    const devices = origin + '/api/v1/system/devices';
    assert.deepEqual(await (await fetch(devices)).json(), { apiVersion: 1, devices: [] });
    const removal = headers => fetch(devices + '/' + id + '/remove', { method: 'POST', headers });
    assert.equal((await removal({ Origin: origin })).status, 403);
    assert.equal((await removal({ 'X-HomeHub-Client': 'management' })).status, 403);
    const removal200 = await removal({ Origin: origin, 'X-HomeHub-Client': 'management' });
    assert.deepEqual([removal200.status, await removal200.json()], [200, { removed: id }]);
    const submit = key =>
      fetch(origin + '/api/v1/system/backups', {
        method: 'POST',
        headers: {
          Origin: origin,
          'X-HomeHub-Client': 'management',
          Prefer: 'respond-async',
          ...(key && { 'Idempotency-Key': key }),
        },
      });
    assert.equal((await submit()).status, 202);
    await waitFor(() => executions === 1 && !journal.pending());
    const request = newOperationId();
    assert.equal((await submit(request)).status, 503);
    assert.equal(executions, 1);
    modern = true;
    assert.equal((await submit(request)).status, 202);
    await waitFor(() => executions === 2 && !journal.pending());
    const duplicate = await submit(request);
    assert.equal(duplicate.status, 202);
    assert.equal((await duplicate.json()).id, request);
    modern = false;
    assert.equal((await submit(request)).status, 503);
    assert.equal(
      (await fetch(origin + '/api/v1/system/operations/' + request).then(reply => reply.json())).status,
      'completed',
    );
    assert.equal(legacyKeyed, 0);
    assert.equal(executions, 2);
    responseUnavailable = true;
    const uncertain = await fetch(origin + '/api/v1/system/status');
    assert.equal(uncertain.status, 409);
    assert.deepEqual(await uncertain.json(), { error: 'operationFailed', errorCode: 'responseUnavailable' });
    assert.match(operationFailure({ errorCode: 'responseUnavailable' }), /ייתכן שהפעולה בוצעה/);
    assert.match(operationFailure({ errorCode: 'diagnosticsUnavailable' }), /לפני ניסיון נוסף/);
    responseUnavailable = false;
    assert.equal((await fetch(origin + '/api/v1/system/status')).status, 200);
    // The way the Platform ends the service.
    await writeFile(join(directory, 'stop'), '');
    assert.deepEqual(await closed, [0, null]);
  },
);

test('a gateway refusal is explained and other failures keep their own message', () => {
  assert.equal(gatewayRefusal(403, { error: 'Forbidden', reason: 'viewOnly' }), 'החשבון מוגדר לצפייה בלבד.');
  assert.equal(gatewayRefusal(403, { error: 'Forbidden', reason: 'homeOnly' }), 'הפעולה זמינה רק במחשב שבבית.');
  assert.equal(gatewayRefusal(403, { error: 'Forbidden' }), undefined);
  assert.equal(gatewayRefusal(409, { reason: 'viewOnly' }), undefined);
  assert.equal(gatewayRefusal(403, null), undefined);
});
