import assert from 'node:assert/strict';
import test from 'node:test';
import { civil, dateAfter, homeRule, inHours, moment, nextTime } from '../../shared/contracts/home-rules.mts';
import { HomeRules } from '../../platform/cluster/home-rules.mts';

const id = 'aaaaaaaa-1111-4111-8111-111111111111';
const unit = '0123456789ab';
const purifier = '12345678';
const cool = { app: 'climate', device: unit, name: 'Room', set: { power: true, temperature: 24 } };
const clean = { app: 'aircare', device: purifier, name: 'Purifier', set: { power: true } };
const rule = (change = {}) => ({
  name: 'Cooling',
  enabled: true,
  when: { kind: 'time', time: '08:00', days: 127 },
  only: [],
  do: [cool],
  ...change,
});
const reading = { app: 'climate', device: unit, name: 'Room', field: 'room', op: 'above', value: 27 };

test('a rule is exact: unknown fields, values out of range and two orders to one device are refused', () => {
  assert.deepEqual(homeRule(rule()), rule());
  const refused = [
    { extra: 1 },
    { name: '' },
    { do: [] },
    { do: [cool, cool] },
    { do: [{ ...cool, set: { power: false, temperature: 24 } }] },
    { do: [{ ...cool, set: { temperature: 31 } }] },
    { do: [{ ...cool, set: { toString: true } }] },
    { do: [{ ...cool, device: '../api' }] },
    { do: [{ app: 'switcher', device: 'a', name: 'Plug', set: { minutes: 5 } }] },
    { do: [{ app: 'camera', device: 'a'.repeat(24), name: 'Yard', set: { nightShot: 2 } }] },
    { when: { kind: 'time', time: '24:00', days: 1 } },
    { when: { kind: 'time', time: '08:00', days: 0 } },
    { when: { kind: 'time', time: '08:00', days: 1, date: '2026-12-31' } },
    { when: { kind: 'time', time: '08:00', date: '2026-02-30' } },
    { when: { kind: 'state', minutes: 121, ...reading } },
    { when: { kind: 'state', minutes: 0, ...reading, op: 'is' } },
    { only: [{ kind: 'hours', from: '08:00', to: '08:00' }] },
    { only: Array(5).fill({ kind: 'hours', from: '08:00', to: '09:00' }) },
  ];
  for (const change of refused) assert.throws(() => homeRule(rule(change)), JSON.stringify(change));
});

test('hours are those of the wall in Israel, also when the clock is moved', () => {
  assert.equal(moment('2026-12-05', '08:00'), Date.parse('2026-12-05T06:00:00Z'));
  assert.equal(moment('2026-07-05', '08:00'), Date.parse('2026-07-05T05:00:00Z'));
  // Spring leaves this hour out, and autumn shows it twice.
  assert.equal(moment('2026-03-27', '02:30'), null);
  assert.equal(moment('2026-10-25', '01:30'), Date.parse('2026-10-24T22:30:00Z'));
  assert.deepEqual(civil(Date.parse('2026-12-05T22:30:00Z')), { date: '2026-12-06', time: '00:30', weekday: 0 });
  assert.equal(dateAfter('2026-12-31', 1), '2027-01-01');
  const saturday = { kind: 'time', time: '08:00', days: 64 };
  const at = Date.parse('2026-12-05T06:00:00Z');
  assert.equal(nextTime(saturday, at), at);
  assert.equal(nextTime(saturday, at + 1), Date.parse('2026-12-12T06:00:00Z'));
  assert.equal(nextTime({ kind: 'time', time: '08:00', date: '2026-12-05' }, at + 1), null);
  assert.equal(inHours({ from: '22:00', to: '06:00' }, '23:10'), true);
  assert.equal(inHours({ from: '22:00', to: '06:00' }, '06:00'), false);
});

/** One home with a cloud, and as many computers as a test needs, all on one clock. */
function home(value, { from = Date.parse('2026-12-05T05:50:00Z') } = {}) {
  let now = from;
  const rules = { [id]: { value, revision: 1 } };
  const asked = [];
  const claims = [];
  const finished = [];
  const granted = new Map();
  const api = {
    origin: 'https://project.supabase.co',
    home: 'home',
    homeRules: async () => (asked.push('read'), { serverNow: now, rules: structuredClone(rules) }),
    homeRuleRuns: async () => (asked.push('runs'), []),
    changeHomeRule: async (key, next, expected) => {
      const old = rules[key];
      if ((old?.revision ?? 0) !== expected) return { conflict: true, row: old ?? null };
      if (next) rules[key] = { value: next, revision: expected + 1 };
      else delete rules[key];
      return { conflict: false, row: rules[key] ?? null };
    },
    claimHomeRule: async (key, revision, at, permit, state) => {
      asked.push('claim');
      claims.push({ at, state });
      if (rules[key]?.revision !== revision) return 'changed';
      if (!granted.has(at)) granted.set(at, permit);
      return granted.get(at) === permit ? 'granted' : 'taken';
    },
    finishHomeRule: async (_permit, results) => void (asked.push('finish'), finished.push(results)),
  };
  function computer({ rank = 0, reach = () => true, values = () => ({}), online = () => true } = {}) {
    let due = true;
    const steps = [];
    const reads = [];
    const failures = [];
    const engine = new HomeRules({
      api: () => api,
      gate: {
        due: () => due,
        read: async (_scope, task) => {
          await task();
          due = false;
        },
      },
      rank: () => rank,
      clock: () => now,
      failed: (action, error) => failures.push([action, error.message]),
      devices: {
        list: async app => {
          reads.push(app);
          return [{ id: app === 'climate' ? unit : purifier, online: online(), values: values() }];
        },
        step: async (step, only) => {
          if (only === 'check') return reach(step) ? 'verified' : 'unreachable';
          steps.push(step.device);
          return 'verified';
        },
      },
    });
    return { engine, steps, reads, failures, stale: () => (due = true) };
  }
  /** Lets time pass, with a turn of every supervisor in each second. */
  async function pass(seconds, ...computers) {
    for (let second = 0; second < seconds; second++) {
      now += 1000;
      for (const { engine } of computers) await engine.tick();
      // An occurrence is carried out beside the turn.
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  return { api, asked, claims, finished, rules, computer, pass };
}

test('an hour is carried out by one computer, and until then the cloud is not asked', async () => {
  const { computer, pass, asked, claims, finished } = home(rule());
  const [first, second] = [computer(), computer({ rank: 1 })];
  await pass(590, first, second);
  assert.deepEqual(asked, ['read', 'read']);
  await pass(120, first, second);
  assert.deepEqual([first.steps, second.steps], [[unit], []]);
  assert.deepEqual(asked.slice(2).sort(), ['claim', 'claim', 'finish']);
  assert.deepEqual(claims[0], { at: '2026-12-05T08:00:00', state: 'running' });
  assert.deepEqual(finished, [['verified']]);
  assert.deepEqual([first.failures, second.failures], [[], []]);
});

test('the computer that reaches the devices acts, and a device that nobody reaches is told as such', async () => {
  const away = home(rule());
  const [far, near] = [away.computer({ reach: () => false }), away.computer({ rank: 1 })];
  await away.pass(620, far, near);
  assert.deepEqual([far.steps, near.steps], [[], [unit]]);
  const none = home(rule());
  const alone = none.computer({ reach: () => false });
  await none.pass(760, alone);
  assert.deepEqual([alone.steps, none.claims.map(({ state }) => state)], [[], ['unreachable']]);
});

test('a rule with several devices waits a little for all of them and then acts on those it reaches', async () => {
  const { computer, pass, claims } = home(rule({ do: [cool, clean] }));
  const one = computer({ reach: ({ device }) => device === unit });
  await pass(620, one);
  assert.equal(claims.length, 0);
  await pass(30, one);
  assert.deepEqual(one.steps, [unit, purifier]);
});

test('an answer of the cloud that was lost is asked for again with the same permit', async () => {
  const { api, computer, pass } = home(rule());
  const claim = api.claimHomeRule;
  let lost = 0;
  api.claimHomeRule = async (...args) => {
    const verdict = await claim(...args);
    if (!lost++) throw new Error('lost');
    return verdict;
  };
  const one = computer();
  await pass(610, one);
  assert.deepEqual(one.steps, [unit]);
});

test('a condition that does not hold leaves the hour out, and the log says so', async () => {
  const { computer, pass, claims } = home(rule({ only: [{ kind: 'hours', from: '09:00', to: '10:00' }] }));
  const one = computer();
  await pass(620, one);
  assert.deepEqual([one.steps, claims.map(({ state }) => state)], [[], ['skipped']]);
});

test('a rule that waits for a device acts when the state begins, once, and not on how things already stood', async () => {
  const when = { kind: 'state', minutes: 1, ...reading };
  const { computer, pass, asked } = home(rule({ when, do: [clean] }));
  let room = 28;
  const one = computer({ values: () => ({ room }) });
  await pass(200, one);
  assert.deepEqual(one.steps, []);
  room = 25;
  await pass(20, one);
  room = 27;
  await pass(50, one);
  assert.deepEqual(one.steps, []);
  await pass(30, one);
  assert.deepEqual(one.steps, [purifier]);
  // It stays warm: nothing more happens, and moving about the limit does not switch the device again and again.
  await pass(60, one);
  room = 26;
  await pass(20, one);
  room = 28;
  await pass(200, one);
  assert.deepEqual(one.steps, [purifier]);
  assert.deepEqual(asked, ['read', 'claim', 'finish']);
  // Only the application that the rule asks about is read, and at most once in ten seconds.
  assert.deepEqual([...new Set(one.reads)], ['climate']);
  assert.ok(one.reads.length <= 60, String(one.reads.length));
});

test('a device that was silent is not an event when it answers again', async () => {
  const { computer, pass } = home(rule({ when: { kind: 'state', minutes: 0, ...reading }, do: [clean] }));
  let room = 25;
  let online = true;
  const one = computer({ values: () => ({ room }), online: () => online });
  await pass(20, one);
  online = false;
  room = 28;
  await pass(120, one);
  online = true;
  await pass(60, one);
  assert.deepEqual(one.steps, []);
});

test('a rule that was changed, stopped or deleted elsewhere is not carried out', async () => {
  const { computer, pass, rules } = home(rule());
  const one = computer();
  await pass(30, one);
  rules[id] = { value: rule({ enabled: false }), revision: 2 };
  one.stale();
  await pass(700, one);
  assert.deepEqual(one.steps, []);
});

test('writing tells apart a saved rule, one that was changed elsewhere and a missing connection', async () => {
  const { api, computer, pass, rules } = home(rule());
  const { engine, steps } = computer();
  assert.deepEqual(await engine.change(id, 1, rule()), { result: 'unavailable' });
  await pass(1, { engine });
  assert.deepEqual(await engine.change(id, 1, rule({ name: 'Other' })), { result: 'saved' });
  assert.equal(engine.view().rules[0].value.name, 'Other');
  assert.deepEqual(await engine.change(id, 1, rule()), { result: 'conflict' });
  assert.throws(() => engine.change(id, 2, { ...rule(), do: [] }));
  assert.deepEqual(await engine.run(id), { result: 'done', outcomes: ['verified'] });
  assert.deepEqual(steps, [unit]);
  assert.deepEqual(await engine.change(id, 2, null), { result: 'saved' });
  assert.deepEqual([rules, engine.view().rules], [{}, []]);
  assert.deepEqual(await engine.run(id), { result: 'missing' });
  api.changeHomeRule = async () => {
    throw new Error('offline');
  };
  assert.deepEqual(await engine.change(id, 0, rule()), { result: 'unavailable' });
});

test('a rule of a newer version is left to the computers that know it', async () => {
  const { computer, pass } = home({ ...rule(), when: { kind: 'sunset' } });
  const one = computer();
  await pass(5, one);
  assert.deepEqual([one.engine.view(), one.failures], [{ connected: true, rules: [] }, []]);
});
