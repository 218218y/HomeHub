import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { ControlPlane, productionDreamePilotDevice } from '../../platform/cluster/control-plane.mts';
import { DreameCloudPilot } from '../../platform/cluster/dreame-cloud-pilot.mts';
import { testWorkspace } from '../workspace.mjs';
import { homeSettings } from '../../platform/home-settings.mts';

function ledger() {
  let current = null;
  const dispatched = [];
  const lease = future => new Date(Date.now() + (future ? 15000 : -1)).toISOString();
  return {
    dispatched,
    expire: () => {
      current.leaseUntil = lease(false);
    },
    node() {
      const node = randomUUID();
      return {
        node,
        api: {
          async dreameLanRun(device, command) {
            assert.equal(device, productionDreamePilotDevice);
            const { operation, runId, total, checkpoint, epoch, version, permit, evidence } = command;
            if (operation === 'read') {
              if (current && (runId ? current.runId === runId : current.state !== 'complete'))
                return { ...current, permit: null };
              return null;
            }
            if (operation === 'prepare') {
              assert.ok(!current);
              current = {
                runId,
                owner: node,
                epoch: 1,
                version: 1,
                total,
                checkpoint,
                stage: 0,
                leaseUntil: lease(true),
                state: 'ready',
                permit: null,
              };
              return { ...current };
            }
            assert.ok(current);
            assert.deepEqual([runId, epoch, version], [current.runId, current.epoch, current.version]);
            if (operation === 'claim') {
              assert.ok(Date.parse(current.leaseUntil) <= Date.now());
              current.owner = node;
              current.epoch++;
              current.leaseUntil = lease(true);
              if (current.state === 'dispatching') {
                current.state = 'review';
                current.permit = null;
              }
            } else {
              assert.equal(current.owner, node);
              assert.ok(Date.parse(current.leaseUntil) > Date.now());
              if (operation === 'release') {
                assert.equal(current.state, 'ready');
                current.leaseUntil = lease(false);
              } else if (operation === 'begin') {
                assert.equal(current.state, 'ready');
                current.state = 'dispatching';
                current.leaseUntil = lease(true);
                current.permit = randomUUID();
                dispatched.push({ node, stage: current.stage });
              } else if (operation === 'settle') {
                assert.equal(permit, current.permit);
                assert.match(evidence, /^[a-f0-9]{64}$/);
                current.permit = null;
                current.state = ++current.stage === current.total ? 'complete' : 'ready';
              } else assert.fail(`Unexpected operation ${operation}`);
            }
            current.version++;
            return { ...current, permit: operation === 'begin' ? current.permit : null };
          },
        },
      };
    },
  };
}

test('the hosted pilot automatically transfers only a settled stage to the standby', async t => {
  const folder = await testWorkspace(t, 'dreame-cloud-pilot');
  const db = ledger();
  const a = db.node();
  const b = db.node();
  const primary = new DreameCloudPilot(join(folder, 'primary.json'));
  const standby = new DreameCloudPilot(join(folder, 'standby.json'));
  await primary.command(a, 'enable', 'primary');
  await standby.command(b, 'enable', 'standby');
  await primary.command(a, 'prepare', '3');
  await standby.tick(() => b);
  assert.deepEqual(db.dispatched, []);
  await primary.tick(() => a);
  assert.deepEqual(db.dispatched, [{ node: a.node, stage: 0 }]);
  await primary.close();
  await standby.tick(() => b);
  assert.equal(standby.status().run.owner, a.node);
  assert.equal(db.dispatched.length, 1);
  db.expire();
  await standby.tick(() => b);
  assert.equal(standby.status().run.owner, b.node);
  assert.equal(standby.status().run.epoch, 2);
  await standby.tick(() => b);
  await standby.tick(() => b);
  assert.deepEqual(db.dispatched, [
    { node: a.node, stage: 0 },
    { node: b.node, stage: 1 },
    { node: b.node, stage: 2 },
  ]);
  await standby.tick(() => b);
  assert.equal(standby.status().run.state, 'complete');
  assert.equal(standby.status().run.stage, 3);
  await standby.close();
});

test('a restarted standby claims an uncertain run for review and never replays the stage', async t => {
  const folder = await testWorkspace(t, 'dreame-cloud-uncertain');
  const db = ledger();
  const a = db.node();
  const b = db.node();
  const primary = new DreameCloudPilot(join(folder, 'primary.json'));
  const standbyFile = join(folder, 'standby.json');
  const standby = new DreameCloudPilot(standbyFile);
  await primary.command(a, 'enable', 'lose-ack');
  await standby.command(b, 'enable', 'standby');
  await primary.command(a, 'prepare', '2');
  await primary.tick(() => a);
  assert.equal(primary.status().run.state, 'dispatching');
  await primary.close();
  await standby.close();
  db.expire();
  const restarted = new DreameCloudPilot(standbyFile);
  await restarted.load();
  await restarted.tick(() => null);
  assert.equal(restarted.status().state, 'waitingForApprovalOrConnection');
  await restarted.tick(() => b);
  await restarted.tick(() => b);
  assert.equal(restarted.status().run.state, 'review');
  assert.equal(restarted.status().run.owner, b.node);
  assert.equal(restarted.status().run.stage, 0);
  assert.deepEqual(db.dispatched, [{ node: a.node, stage: 0 }]);
  await restarted.close();
});

test('the hosted coordinator rejects device IDs outside its fixed simulation scope', async () => {
  const accessToken = `test.${Buffer.from(JSON.stringify({ role: 'authenticated', sub: randomUUID() })).toString('base64url')}.test`;
  const api = new ControlPlane({
    origin: homeSettings.cloudProject,
    home: randomUUID(),
    publishableKey: 'sb_publishable_fixture',
    accessToken,
  });
  assert.throws(() => api.dreameLanRun(randomUUID(), { operation: 'read' }), /unavailable on this project/);
  await assert.rejects(api.dreameLanBind(randomUUID(), randomUUID(), true), /unavailable on this project/);
});
