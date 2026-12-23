import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  commandPolicies,
  requireCommand,
  requireCommandAvailability,
  isCommand,
} from '../platform/supervisor-policy.mts';
import { createSupervisorDispatcher } from '../platform/supervisor-dispatch.mts';
import { lifecycleCommands, backupCommands } from '../platform/supervisor-maintenance.mts';
import { clusterCommands } from '../platform/cluster/supervisor-commands.mts';
import { operations } from '../platform/operations.mts';
import { testWorkspace } from './workspace.mjs';

const backup = 'a'.repeat(32);
const queries = [
  'status',
  'support',
  'events',
  'cluster-configuration',
  'operations',
  'queue-operation',
  'queue-operation-keyed',
  'queue-operation-clock',
  'backups',
];
const actions = ['backup', 'restore', 'start', 'stop', 'restart', 'rollback'];
const trialCommands = ['ping', 'status', 'support', 'lan-status', 'open-target', 'shutdown'];
const shadowDenied = [
  'lan-account',
  'web-ui',
  'dev-lighting-prepare',
  'dreame-shortcuts',
  'cluster-dreame-run',
  'transfer-apply',
  'restore',
  'restore-portable',
  'restore-disaster',
  'migrate',
];
const shadowHubOnly = ['install', 'update', 'repair', 'start', 'restart', 'rollback'];
function argsFor(command) {
  switch (command) {
    case 'lan-account':
      return ['list'];
    case 'web-ui':
      return ['status'];
    case 'restore':
      return ['camera', backup];
    default:
      return Array(commandPolicies[command].arity[0]).fill('camera');
  }
}

test('supervisor command inventory preserves operator and web permissions and trial and shadow fences', () => {
  for (const command of Object.keys(commandPolicies)) {
    const args = argsFor(command);
    assert.equal(requireCommand(command, args, 'operator'), command);
    if (queries.includes(command) || actions.includes(command))
      assert.equal(requireCommand(command, args, 'web'), command);
    else assert.throws(() => requireCommand(command, args, 'web'), /Forbidden/);
    if (trialCommands.includes(command))
      assert.doesNotThrow(() => requireCommandAvailability(command, args, true, false));
    else assert.throws(() => requireCommandAvailability(command, args, true, false), /activation/);
    if (shadowDenied.includes(command) || shadowHubOnly.includes(command)) {
      assert.throws(() => requireCommandAvailability(command, args, false, true), /shadow mode/);
      if (shadowHubOnly.includes(command))
        assert.doesNotThrow(() => requireCommandAvailability(command, ['hub', ...args.slice(1)], false, true));
    } else assert.doesNotThrow(() => requireCommandAvailability(command, args, false, true));
  }
  for (const command of ['constructor', '__proto__', 'toString', 'unknown']) {
    assert.equal(isCommand(command), false);
    assert.throws(() => requireCommand(command, [], 'operator'), /Unknown operation/);
    assert.throws(() => requireCommand(command, [], 'web'), /Forbidden/);
  }
  assert.equal(isCommand({ toString: null }), false);
  for (const action of actions) {
    for (const target of ['hub', 'all']) {
      const args = action === 'restore' ? [target, backup] : [target];
      if (action === 'backup') assert.doesNotThrow(() => requireCommand(action, args, 'web'));
      else assert.throws(() => requireCommand(action, args, 'web'), /Forbidden/);
    }
  }
});

test('supervisor validates command shape before availability checks or handler dispatch', async () => {
  let reads = 0,
    calls = 0;
  let trial = false,
    shadow = false;
  const handlers = Object.fromEntries(
    Object.keys(commandPolicies).map(command => [command, args => ({ command, args, calls: ++calls })]),
  );
  assert.throws(() => createSupervisorDispatcher({}, async () => ({ trial, shadow })), /wiring/);
  assert.throws(
    () => createSupervisorDispatcher({ ...handlers, extra: () => {} }, async () => ({ trial, shadow })),
    /wiring/,
  );
  const dispatch = createSupervisorDispatcher(handlers, async () => {
    reads++;
    return { trial, shadow };
  });
  for (const [command, args, mode] of [
    ['status', ['unexpected'], 'operator'],
    ['restore', ['camera', 'invalid'], 'web'],
    ['start', ['camera', 'extra'], 'web'],
    ['rollback', ['camera', 'code-only'], 'web'],
    ['lan-account', ['revoke', 'family', 'extra'], 'operator'],
    ['cluster-pair', ['mail'], 'operator'],
    ['start', ['hub'], 'web'],
    ['toString', [], 'operator'],
  ])
    await assert.rejects(dispatch(command, args, mode));
  await assert.rejects(dispatch('transfer-apply', ['camera', backup], 'operator'), /BACKUP_ID replace/);
  await assert.rejects(dispatch('restore-disaster', ['camera', backup], 'operator'), /BACKUP_ID preserve-original/);
  assert.equal(reads, 0);
  assert.equal(calls, 0);
  trial = true;
  await assert.rejects(dispatch('start', ['camera'], 'operator'), /activation/);
  assert.equal(calls, 0);
  trial = false;
  shadow = true;
  await assert.rejects(dispatch('restore', ['camera', backup], 'operator'), /shadow/);
  assert.equal(calls, 0);
  assert.deepEqual(await dispatch('status', [], 'web'), { command: 'status', args: [], calls: 1 });
  handlers.status = () => {
    throw new Error('Wiring changed');
  };
  assert.deepEqual(await dispatch('status', [], 'web'), { command: 'status', args: [], calls: 2 });
});

test('typed lifecycle routes preserve package, rollback and component arguments without granting unknown components', async () => {
  const registry = { apps: { hub: {}, camera: {}, 'fixture-device': {} } };
  const calls = [];
  const lifecycle = Object.fromEntries(
    ['update', 'repair', 'change', 'rollback', 'migrate'].map(action => [
      action,
      (...args) => {
        calls.push([action, ...args]);
        return { ok: true };
      },
    ]),
  );
  const handlers = lifecycleCommands(registry, lifecycle, async () => ({ supervisor: false }));
  const path = resolve('fixture-package');
  await handlers.install(['fixture-device', path], 'operator');
  await handlers.update(['camera', path], 'operator');
  await handlers.repair(['camera', path], 'operator');
  await handlers.start(['camera'], 'web');
  await handlers.stop(['camera'], 'web');
  await handlers.restart(['camera'], 'web');
  await handlers.rollback(['camera', 'code-only'], 'operator');
  await handlers.rollback(['camera'], 'web');
  await handlers.migrate(['camera', path, 'old-data', 'old-yaml'], 'operator');
  assert.deepEqual(calls, [
    ['update', 'fixture-device', path, false],
    ['update', 'camera', path, true],
    ['repair', 'camera', path],
    ['change', 'camera', 'start'],
    ['change', 'camera', 'stop'],
    ['change', 'camera', 'restart'],
    ['rollback', 'camera', 'code-only'],
    ['rollback', 'camera', undefined],
    ['migrate', 'camera', path, 'old-data', 'old-yaml'],
  ]);
  assert.throws(() => handlers.start(['constructor'], 'operator'), /Unknown component/);
  assert.throws(() => handlers.install(['camera', ''], 'operator'), /source package/);
  assert.deepEqual(await handlers.shutdown([], 'operator'), { supervisor: false });
});

test('backup handlers preserve recovery intent and reject invalid inputs before taking a storage lock', async () => {
  const calls = [];
  const recovery = {
    report: { status: 'recoveryRequired' },
    check: async (...args) => {
      calls.push(args);
      recovery.report = { status: 'clear' };
    },
  };
  const handlers = backupCommands({
    registry: { apps: { hub: {}, camera: {} } },
    recovery,
    lifecycle: {},
    runMaintenance: async () => {
      assert.fail('Invalid request reached maintenance');
    },
  });
  assert.deepEqual(await handlers['restore-recovery']([], 'operator'), { status: 'clear' });
  assert.deepEqual(calls, [[false, false]]);
  assert.throws(() => handlers.restore(['camera', 'bad'], 'operator'), /Invalid backup ID/);
  assert.throws(() => handlers.backup(['toString'], 'operator'), /Unknown component/);
  assert.throws(() => handlers['transfer-apply'](['camera', backup, 'append'], 'operator'), /replace/);
  assert.throws(() => handlers['restore-disaster'](['camera', backup, 'replace'], 'operator'), /preserve-original/);
});

test('cluster handlers retain shadow and identity checks without invoking hardware on invalid requests', async () => {
  const agent = {
    shadow: false,
    configured: false,
    status: () => ({ mode: 'standalone' }),
    configuration: () => null,
    dreameLanApi: () => null,
  };
  const dreame = { status: () => ({ state: 'disabled' }) };
  const handlers = clusterCommands({
    agent,
    dreame,
    dreamePilot: {},
    dreameHistory: dreame,
    pilot: {},
    pilotStatus: () => ({ enabled: false }),
    ids: ['hub', 'lighting'],
    runMaintenance: async () => {
      assert.fail('Invalid request reached maintenance');
    },
    ensureEnrollmentReady: async () => {
      assert.fail('Enrollment attempted');
    },
    shutdownGateway: () => {
      assert.fail('Gateway shutdown attempted');
    },
    executable: async () => {
      assert.fail('Hardware invocation attempted');
    },
  });
  assert.deepEqual(handlers['cluster-configuration']([], 'web'), { apiVersion: 1, data: null });
  assert.deepEqual(handlers['cluster-status']([], 'operator'), {
    mode: 'standalone',
    lightingPilot: { enabled: false },
    dreameReplica: { state: 'disabled' },
    dreameHistory: { state: 'disabled' },
  });
  await assert.rejects(handlers['cluster-pair'](['user', 'password'], 'operator'), /Configure a cluster installation/);
  await assert.rejects(
    handlers['cluster-dreame-handoff'](['prepare', crypto.randomUUID(), '2'], 'operator'),
    /approved LAN shadow/,
  );
  assert.throws(() => handlers['cluster-lighting-pilot'](['disable'], 'operator'), /Use cluster-lighting-pilot/);
  await assert.rejects(
    handlers['cluster-observe'](['camera', crypto.randomUUID(), '192.168.1.1'], 'operator'),
    /Use cluster-observe/,
  );
  await assert.rejects(
    handlers['cluster-power-preflight'](['lighting', crypto.randomUUID(), '8.8.8.8'], 'operator'),
    /private IPv4/,
  );
});

test('queued failures settle once with a safe result when the diagnostic reporter is unavailable or malformed', async t => {
  const directory = await testWorkspace(t, 'rpc-operation');
  let executed = 0;
  let reports = 0;
  const journal = await operations(
    directory,
    () => {
      executed++;
      throw new Error('Private detail');
    },
    () => {
      if (++reports === 1) throw new Error('Private reporter detail');
      return { error: null, errorId: 'private' };
    },
  );
  for (let i = 0; i < 2; i++) {
    const accepted = await journal.enqueue('backup', ['camera']);
    for (let attempt = 0; journal.pending() && attempt < 100; attempt++) await delay(10);
    const result = journal.get(accepted.id);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'diagnosticsUnavailable');
    assert.equal(result.errorId, undefined);
    assert.doesNotMatch(result.error, /Private|private/);
  }
  assert.equal(executed, 2);
  const reopened = await operations(directory, () => {
    assert.fail('A failed operation was replayed');
  });
  assert.equal(reopened.pending(), false);
});
