import assert from 'node:assert/strict';
import test from 'node:test';
import { readOperation, readStatus, submitOperation, operationResult } from '../hub/frontend/system-client.ts';

const id = 'a'.repeat(32);
const date = '2026-11-28T18:00:00Z';
const app = { id: 'camera', label: 'מצלמות', url: 'http://127.0.0.1:38737/cameras/',
  port: 38737, status: 'ready', active: { buildId: id, version: '1.0.0' }, previous: null,
  desired: 'running', processId: 100, startedAt: date, checkedAt: date, reason: null,
  inMaintenance: false, recovery: null, dependency: { ready: true } };

test('Hub accepts complete local status and rejects unsafe or incomplete status data', async t => {
  let item = app;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ apiVersion: 1, apps: [item] }));
  assert.deepEqual((await readStatus(new AbortController().signal)).apps, [app]);
  for (const invalid of [{ ...app, url: 'javascript:alert(1)' }, { ...app, checkedAt: 'yesterday' }, { id: app.id, status: 'ready' }]) {
    item = invalid;
    await assert.rejects(readStatus(new AbortController().signal), /אינה תקינה/);
  }
});

test('Hub validates operation identities and keeps terminal effects visible', async t => {
  const accepted = { id, action: 'restore', args: ['dreame'], status: 'queued', queuedAt: date };
  let reply = accepted;
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  assert.equal((await submitOperation('backups/' + id + '/dreame/restore', id)).id, id);
  assert.equal(request.mock.calls[0].arguments[1].method, 'POST');
  assert.equal(request.mock.calls[0].arguments[1].headers['Idempotency-Key'], id);
  const signal = new AbortController().signal;
  reply = { ...accepted, status: 'completed', result: { reauthenticate: ['dreame'], restartPending: ['dreame'] } };
  assert.match(operationResult(await readOperation(id, signal)), /יש להתחבר מחדש/);
  assert.match(operationResult(reply), /הפעלת הרכיב עדיין ממתינה/);
  assert.equal(request.mock.calls[1].arguments[0], '/api/v1/system/operations/' + id);
  reply = { ...reply, id: 'b'.repeat(32) };
  await assert.rejects(readOperation(id, signal), /אינה תקינה/);
});
