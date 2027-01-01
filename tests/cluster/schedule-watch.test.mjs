import assert from 'node:assert/strict';
import test from 'node:test';
import { ScheduleWatch } from '../../platform/cluster/schedule-watch.mts';

const minute = 60_000;
const id = 'aaaaaaaa-1111-4111-8111-111111111111';
const room = { app: 'climate', device: '0123456789ab', name: 'Room', set: { power: true } };
const hall = { ...room, device: 'ba9876543210', name: 'Hall' };
// Saturday, the fifth of December 2026, a few minutes before eight in the morning.
const start = Date.parse('2026-12-05T05:50:00Z');
const eight = Date.parse('2026-12-05T06:00:00Z');
const rule = (change = {}) => ({
  ...{ name: 'Morning', enabled: true, only: [], do: [room, hall] },
  ...{ when: { kind: 'time', time: '08:00', days: 127 }, ...change },
});

function home(value, { rank = 0, report = () => null } = {}) {
  const state = { now: start, runs: [], asked: 0, connected: true, saved: null, reports: [] };
  const rules = [{ id, revision: 1, value }];
  const told = [];
  const computer = () =>
    new ScheduleWatch({
      rules: {
        view: () => ({ connected: state.connected, rules }),
        runs: async () => (state.asked++, [...state.runs].sort((a, b) => b.at - a.at)),
        now: () => state.now,
      },
      report: async app => report(app, state),
      rank: () => rank,
      happened: ({ key, title, at, code, steps }) =>
        told.push([key, title, at, code, ...steps.map(({ name, code }) => name + ' ' + code)]),
      storage: { read: async () => state.saved, write: async value => void (state.saved = structuredClone(value)) },
    });
  async function pass(watch, minutes) {
    for (let index = 0; index < minutes * 2; index++) {
      state.now += minute / 2;
      await watch.tick();
    }
  }
  return { state, rules, told, computer, pass };
}
const run = (at, state, outcomes, steps = [room, hall]) => ({ rule: id, name: 'Morning', state, at, steps, outcomes });

test('a rule that every computer missed is told once, after its last chance', async () => {
  const { state, told, computer, pass } = home(rule());
  const watch = computer();
  await pass(watch, 13);
  assert.deepEqual([state.asked, told], [0, []]);
  await pass(watch, 60);
  assert.deepEqual([state.asked, told], [1, [['rule ' + id, 'Morning', eight, 'missed']]]);
  // A computer that was off looks back at what happened meanwhile, by what it saved.
  state.now += 23 * 60 * minute;
  state.runs = [run(eight + 24 * 60 * minute + 2000, 'done', ['verified', 'verified'])];
  const again = computer();
  await again.load();
  await pass(again, 1);
  assert.deepEqual(told.at(-1).slice(2), [eight + 24 * 60 * minute + 2000, null]);
  assert.equal(told.filter(([, , , code]) => code === 'missed').length, 1);
});

test('the outcome of a rule names the devices that did not do it', async () => {
  for (const [state, outcomes, expected] of [
    ['done', ['verified', 'sent'], [null]],
    ['done', ['verified', 'rejected'], ['partly', 'Hall rejected']],
    ['done', ['unreachable', 'rejected'], ['failed', 'Room unreachable', 'Hall rejected']],
    ['done', ['unconfirmed', 'unconfirmed'], ['unconfirmed', 'Room unconfirmed', 'Hall unconfirmed']],
    ['unreachable', null, ['unreachable', 'Room unreachable', 'Hall unreachable']],
  ]) {
    const world = home(rule());
    world.state.runs = [run(eight + 3000, state, outcomes)];
    await world.pass(world.computer(), 20);
    assert.deepEqual(world.told, [['rule ' + id, 'Morning', eight + 3000, ...expected]], state + outcomes);
  }
});

test('a condition that left the hour out is no failure, and a run without an end is', async () => {
  const skipped = home(rule());
  skipped.state.runs = [run(eight + 2000, 'skipped', null)];
  await skipped.pass(skipped.computer(), 30);
  assert.deepEqual(skipped.told, []);
  const night = home(rule({ only: [{ kind: 'hours', from: '20:00', to: '23:00' }] }));
  await night.pass(night.computer(), 30);
  assert.deepEqual([night.told, night.state.asked], [[], 0]);
  const lost = home(rule());
  lost.state.runs = [run(eight + 2000, 'running', null)];
  await lost.pass(lost.computer(), 20);
  assert.deepEqual(lost.told, []);
  // Also when the computer that began it was turned off in the middle.
  const again = lost.computer();
  await again.load();
  await lost.pass(again, 30);
  assert.deepEqual(lost.told.at(-1)?.slice(3), ['lost']);
});

test('a rule is answerable only from when it was written as it is, and only while it is enabled', async () => {
  const world = home(rule());
  const watch = world.computer();
  await world.pass(watch, 5);
  world.rules[0] = { id, revision: 2, value: rule({ when: { kind: 'time', time: '07:54', days: 127 } }) };
  await world.pass(watch, 30);
  assert.deepEqual(world.told, []);
  const off = home(rule({ enabled: false }));
  await off.pass(off.computer(), 30);
  assert.deepEqual([off.told, off.state.asked], [[], 0]);
});

test('without the cloud nothing is judged, and it is caught up afterwards', async () => {
  const world = home(rule());
  const watch = world.computer();
  await world.pass(watch, 2);
  world.state.connected = false;
  await world.pass(watch, 60);
  assert.deepEqual([world.told, world.state.asked], [[], 0]);
  world.state.connected = true;
  await world.pass(watch, 2);
  assert.deepEqual(
    world.told.map(([, , , code]) => code),
    ['missed'],
  );
});

test('a rule that this computer carried out is looked up even if it waits for a device', async () => {
  const when = { kind: 'state', minutes: 0, ...room, set: undefined, field: 'room', op: 'above', value: 27 };
  const world = home(rule({ when }));
  const watch = world.computer();
  await world.pass(watch, 30);
  assert.equal(world.state.asked, 0);
  watch.acted();
  world.state.runs = [run(world.state.now, 'done', ['rejected', 'rejected'])];
  await world.pass(watch, 3);
  assert.deepEqual([world.state.asked, world.told[0][3]], [1, 'failed']);
});

test('an application tells of its own schedules, and only the first computer of the home had to be there', async () => {
  const of = { id: 's1', title: 'Evening', at: start + 30_000 };
  const results = [
    { ...of, device: 'Room', code: null },
    { ...of, device: 'Hall', code: 'rejected' },
    { ...of, id: 's2', device: 'Room', code: 'missed' },
    { ...of, id: 's3', device: 'Room', code: 'unreachable' },
  ];
  const report = app => (app === 'climate' ? { results, expected: [] } : null);
  const first = home(rule({ enabled: false }), { report });
  await first.pass(first.computer(), 1);
  assert.deepEqual(
    first.told.map(([key, , , ...rest]) => [key, ...rest]),
    [
      ['schedule climate s1', 'partly', 'Hall rejected'],
      ['schedule climate s2', 'computerOff'],
      ['schedule climate s3', 'failed', 'Room unreachable'],
    ],
  );
  const other = home(rule({ enabled: false }), { report, rank: 1 });
  await other.pass(other.computer(), 1);
  assert.deepEqual(
    other.told.map(([key]) => key),
    ['schedule climate s1'],
  );
});

test('a shared schedule that left no outcome at its hour was carried out by nobody', async () => {
  const of = { id: 'p1', title: 'Night', device: 'Purifier', version: '1:a' };
  const when = { kind: 'time', time: '08:00', days: 127 };
  for (const [last, expected] of [
    [null, ['missed']],
    [eight + 1000, []],
  ]) {
    const report = (app, { now }) =>
      app === 'aircare' ? { results: [], expected: [{ ...of, when, last: now > eight + 1000 ? last : null }] } : null;
    const world = home(rule({ enabled: false }), { report });
    await world.pass(world.computer(), 25);
    assert.deepEqual(
      world.told.map(([, , , code]) => code),
      expected,
    );
  }
});
