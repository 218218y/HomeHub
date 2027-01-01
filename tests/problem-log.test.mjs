import assert from 'node:assert/strict';
import test from 'node:test';
import { isProblem, needsAttention } from '../shared/contracts/home-problems.mts';
import { ProblemLog } from '../platform/problem-log.mts';
import { systemConditions } from '../platform/system-conditions.mts';

const minute = 60_000;
const day = 24 * 60 * minute;

async function fixture(saved = null) {
  const clock = { now: 1_800_000_000_000 };
  const disk = { value: saved, writes: 0, full: false };
  const open = async () => {
    const log = new ProblemLog(
      {
        read: async () => structuredClone(disk.value),
        write: async value => {
          if (disk.full) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
          disk.writes++;
          disk.value = structuredClone(value);
        },
      },
      () => clock.now,
    );
    await log.load();
    return log;
  };
  return { clock, disk, open, log: await open() };
}
const occurrence = (at, code, steps = []) => ({
  ...{ key: 'rule 1', app: 'climate', title: 'Morning', at },
  ...{ code, steps },
});
const offline = { key: 'cloud', code: 'cloudOffline', app: 'platform', patience: 15 * minute };
const waiting = log => log.view().problems.filter(needsAttention);

test('a schedule that failed waits until it is read, and comes back only with a new failure', async () => {
  const { clock, log } = await fixture();
  const first = clock.now + minute;
  clock.now += 5 * minute;
  log.happened(occurrence(first, 'failed'));
  log.happened(occurrence(first, 'failed'));
  const [problem] = waiting(log);
  assert.ok(isProblem(problem));
  assert.deepEqual([problem.count, problem.first, problem.last], [1, first, first]);
  log.seen(log.view().mark);
  // The outcome of the same hour became more exact, which is no news.
  log.happened(occurrence(first, 'partly', [{ app: 'climate', name: 'Room', code: 'rejected' }]));
  assert.deepEqual([waiting(log).length, log.view().problems[0].code], [0, 'partly']);
  clock.now += day;
  log.happened(occurrence(first + day, 'failed'));
  log.happened(occurrence(first, 'failed'));
  assert.deepEqual([waiting(log)[0].count, waiting(log)[0].last], [2, first + day]);
  // It works again, but nobody knows yet that it did not.
  clock.now += day;
  log.happened(occurrence(first + 2 * day, null));
  assert.deepEqual([waiting(log).length, waiting(log)[0].open], [1, false]);
});

test('what only this computer saw never replaces what is known', async () => {
  const { clock, log } = await fixture();
  clock.now += minute;
  const at = clock.now;
  log.happened({ ...occurrence(at, 'failed'), hint: true });
  assert.equal(log.view().problems[0].code, 'failed');
  log.happened(occurrence(at, 'partly'));
  log.happened({ ...occurrence(at, 'failed'), hint: true });
  assert.deepEqual([log.view().problems[0].code, log.view().problems[0].count], ['partly', 1]);
});

test('what was there before the list began, or came after it was read, is not marked as read', async () => {
  const { clock, log } = await fixture();
  log.happened(occurrence(clock.now - minute, 'failed'));
  assert.equal(log.view().problems.length, 0);
  clock.now += minute;
  log.happened(occurrence(clock.now, 'failed'));
  const { mark } = log.view();
  log.happened({ ...occurrence(clock.now, 'failed'), key: 'rule 2' });
  log.seen(mark);
  assert.deepEqual(
    waiting(log).map(({ key }) => key),
    ['rule 2'],
  );
});

test('a condition is told once it lasts, is over by itself, and a short pause does not make it new', async () => {
  const { clock, log } = await fixture();
  const pass = (minutes, list) => {
    for (let index = 0; index < minutes; index++) {
      clock.now += minute;
      log.conditions(list);
    }
  };
  pass(14, [offline]);
  pass(1, []);
  pass(15, [offline]);
  assert.equal(waiting(log).length, 0);
  pass(1, [offline]);
  assert.equal(waiting(log).length, 1);
  log.seen(log.view().mark);
  pass(5, []);
  assert.equal(log.view().problems[0].open, false);
  pass(20, [offline]);
  assert.deepEqual([waiting(log).length, log.view().problems[0].open], [0, true]);
  pass(90, []);
  assert.equal(waiting(log).length, 0);
  pass(16, [offline]);
  assert.deepEqual([waiting(log).length, log.view().problems.length], [1, 1]);
  pass(1, []);
  assert.equal(waiting(log).length, 0, 'what is over needs nobody');
});

test('faults of the software are counted and never ask for attention', async () => {
  const { clock, disk, log } = await fixture();
  const error = { level: 'error', action: 'log.local_home.supervision', code: 'TimeoutError' };
  for (let index = 0; index < 40; index++) log.fault('climate', error);
  log.fault('climate', { ...error, level: 'warning' });
  log.fault('climate', { ...error, code: 'aborted' });
  log.fault('gateway', { level: 'error', action: 'GET /apps/climate/api', code: 'http502' });
  const [fault, ...others] = log.view().problems;
  assert.deepEqual([fault.count, fault.app, fault.code, others.length], [40, 'climate', 'TimeoutError', 0]);
  assert.ok(isProblem(fault));
  assert.equal(waiting(log).length, 0);
  // The first write is of the new list; a stream of faults after it is gathered.
  await log.flush();
  for (let index = 0; index < 40; index++) {
    log.fault('climate', error);
    await log.flush();
  }
  assert.equal(disk.writes, 1);
  await log.flush(true);
  assert.equal(disk.value.problems[0].count, 80);
  clock.now += 31 * day;
  log.happened(occurrence(clock.now, 'failed'));
  await log.flush();
  assert.deepEqual(
    disk.value.problems.map(({ kind }) => kind),
    ['schedule'],
  );
});

test('the list outlives a restart and a full disk, and a damaged one begins anew', async () => {
  const { clock, disk, log, open } = await fixture();
  clock.now += minute;
  log.happened(occurrence(clock.now, 'failed'));
  disk.full = true;
  await assert.rejects(log.flush(), { code: 'ENOSPC' });
  disk.full = false;
  await log.flush();
  assert.deepEqual((await open()).view(), log.view());
  disk.value.problems.push({ key: 'x' });
  assert.equal((await open()).view().problems.length, 1);
  disk.value = { problems: 7 };
  await assert.rejects(open());
});

const healthy = () => ({
  apps: [{ id: 'climate', status: 'ready', reason: null }],
  automaticBackup: { status: 'current' },
  restoreRecovery: { status: 'clear' },
  operationJournal: 'ready',
  eventJournal: { status: 'ready' },
  cluster: { mode: 'replica', state: 'synced' },
  lan: { configError: null, listeners: [{ id: 'a', path: 'remote', enabled: true, listening: true }] },
});

test('a computer in order has nothing to tell, also while it is not in the cloud by choice', () => {
  assert.deepEqual(systemConditions(healthy(), 1900), []);
  assert.deepEqual(systemConditions({ ...healthy(), cluster: { mode: 'standalone', state: 'standalone' } }, null), []);
  const stopped = { ...healthy(), apps: [{ id: 'climate', status: 'stopped', reason: null }] };
  assert.deepEqual(systemConditions(stopped, null), []);
});

test('everything that is not in order on a computer is named with its part', () => {
  const found = systemConditions(
    {
      apps: [{ id: 'climate', status: 'retrying', reason: 'notListening' }],
      automaticBackup: { status: 'insufficientSpace' },
      restoreRecovery: { status: 'pending' },
      operationJournal: 'journalUnavailable',
      eventJournal: { status: 'ready' },
      cluster: { mode: 'replica', state: 'offline' },
      lan: {
        configError: null,
        listeners: [
          { id: 'a', path: 'remote', enabled: true, listening: false },
          { id: 'b', path: 'local', enabled: false, listening: false },
        ],
      },
    },
    -4800,
  );
  assert.deepEqual(
    found.map(({ app, code, amount }) => [app, code, ...(amount ? [amount] : [])]),
    [
      ['climate', 'notListening'],
      ['platform', 'restoreRecovery'],
      ['platform', 'backupNoSpace'],
      ['platform', 'journalUnavailable'],
      ['platform', 'cloudOffline'],
      ['gateway', 'gatewayRemote'],
      ['platform', 'clockBehind', 4.8],
    ],
  );
});
