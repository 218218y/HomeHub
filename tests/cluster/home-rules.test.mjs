import assert from 'node:assert/strict';
import test from 'node:test';
import { civil, dateAfter, homeRule, inHours, moment, nextTime } from '../../shared/contracts/home-rules.mts';
import { dateOf, dayOf, isWorkday, restDay, restMoments, sunset } from '../../shared/contracts/rest-days.mts';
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
const shabbat = { kind: 'rest', edge: 'before', minutes: 120, of: 'all', whole: true, place: 'jerusalem' };
const reading = { app: 'climate', device: unit, name: 'Room', field: 'room', op: 'above', value: 27 };

test('a rule is exact: unknown fields, values out of range and two orders to one device are refused', () => {
  assert.deepEqual(homeRule(rule()), rule());
  assert.deepEqual(homeRule(rule({ when: shabbat })), rule({ when: shabbat }));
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
    { when: { ...shabbat, minutes: 20 } },
    { when: { ...shabbat, place: 'toString' } },
    { when: { ...shabbat, edge: 'during' } },
    { when: { ...shabbat, of: 'shabbat' } },
    { when: { ...shabbat, days: 1 } },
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

test('the holidays are those of the Hebrew calendar, for two hundred years', () => {
  const calendar = new Intl.DateTimeFormat('en-u-ca-hebrew', { timeZone: 'UTC', day: 'numeric', month: 'long' });
  const names = {
    ...{ '1 Tishri': 'new-year', '2 Tishri': 'new-year', '10 Tishri': 'atonement', '15 Tishri': 'sukkot' },
    ...{ '22 Tishri': 'simchat-torah', '15 Nisan': 'passover', '21 Nisan': 'passover-end', '6 Sivan': 'shavuot' },
  };
  const between = /^(?:(?:1[6-9]|2[01]) Tishri|(?:1[6-9]|20) Nisan)$/;
  for (let day = dayOf('1950-01-01'); day < dayOf('2150-01-01'); day++) {
    const parts = Object.fromEntries(calendar.formatToParts(day * 86_400_000).map(({ type, value }) => [type, value]));
    const hebrew = parts.day + ' ' + parts.month;
    const saturday = new Date(day * 86_400_000).getUTCDay() === 6 ? 'shabbat' : undefined;
    const expected = names[hebrew] ?? saturday ?? (between.test(hebrew) ? 'between' : undefined);
    if (restDay(day) !== expected) assert.fail(`${dateOf(day)} is ${hebrew}: ${restDay(day)} instead of ${expected}`);
  }
});

test('the sunset is that of the published tables, to half a minute', () => {
  // Hebcal, for a level horizon.
  for (const [date, place, expected] of [
    ['2027-01-01', 'jerusalem', '14:46:14'],
    ['2027-06-21', 'jerusalem', '16:47:43'],
    ['2027-06-21', 'haifa', '16:51:07'],
    ['2027-12-21', 'eilat', '14:45:12'],
  ])
    assert.ok(Math.abs(sunset(dayOf(date), place) - Date.parse(`${date}T${expected}Z`)) < 30_000, date + place);
});

test('a rule acts before a run of days of rest and after it, never inside', () => {
  const coming = (change, from, count = 1) => {
    const moments = restMoments({ ...shabbat, ...change }, Date.parse(from + 'T00:00:00Z'));
    return Array.from({ length: count }, () => moments.next().value).map(({ at, day }) => {
      const { date, time } = civil(at);
      return [date, time, day].join(' ');
    });
  };
  const after = { edge: 'after', minutes: 180 };
  assert.deepEqual(coming({}, '2027-01-01'), ['2027-01-01 14:46 shabbat']);
  assert.deepEqual(coming(after, '2027-01-01'), ['2027-01-02 19:47 shabbat']);
  // Passover of 2027 begins on Thursday, and its last day is Wednesday.
  assert.deepEqual(coming({}, '2027-04-18'), ['2027-04-21 17:11 passover']);
  assert.deepEqual(coming(after, '2027-04-18'), ['2027-04-28 22:17 passover-end']);
  // With the days between as days of work, the Shabbat inside is one of its own.
  assert.deepEqual(
    coming({ whole: false }, '2027-04-18', 3).map(row => row.slice(0, 10)),
    ['2027-04-21', '2027-04-23', '2027-04-27'],
  );
  assert.deepEqual(
    coming({ whole: false, of: 'holidays' }, '2027-04-18', 2).map(row => row.slice(0, 10)),
    ['2027-04-21', '2027-04-27'],
  );
  // The new year of 2027 is on Shabbat and Sunday: whoever chose only one of the two still gets the whole of it.
  assert.deepEqual(coming({ of: 'shabbat', whole: false, ...after }, '2027-09-29'), ['2027-10-03 21:23 new-year']);
  assert.deepEqual(coming({ of: 'holidays' }, '2027-09-29'), ['2027-10-01 16:24 new-year']);
  // Half a day after the sunset is the next date, and it is still found from there.
  assert.deepEqual(coming({ edge: 'after', minutes: 720 }, '2027-01-03'), ['2027-01-03 04:47 shabbat']);
  assert.equal(nextTime(shabbat, Date.parse('2027-01-01T12:46:00Z')), Date.parse('2027-01-01T12:46:00Z'));
});

test('a rule of chosen days is carried out on Shabbat and holidays like on any other day', async () => {
  // A Shabbat, the first day of Passover, and the Day of Atonement.
  for (const date of ['2027-01-02', '2027-04-22', '2027-10-11']) {
    const { computer, pass, claims } = home(rule(), { from: moment(date, '07:59') });
    const alone = computer();
    await pass(90, alone);
    assert.deepEqual([alone.steps, claims], [[unit], [{ at: date + 'T08:00:00', state: 'running' }]]);
  }
});

test('a daily rule can leave out Shabbat and holidays, with some time around them', async () => {
  const workdays = { kind: 'workdays', before: 120, after: 120, of: 'all', whole: true, place: 'jerusalem' };
  assert.deepEqual(homeRule(rule({ only: [workdays] })), rule({ only: [workdays] }));
  for (const change of [{ before: 0 }, { of: 'none' }, { edge: 'before' }])
    assert.throws(() => homeRule(rule({ only: [{ ...workdays, ...change }] })));
  const works = (date, time, change) => isWorkday({ ...workdays, ...change }, moment(date, time));
  // The sunset of Friday is at 16:46, and of Shabbat a minute later.
  assert.deepEqual(
    ['14:45', '14:47', '22:30'].map(time => works('2027-01-01', time)),
    [true, false, false],
  );
  assert.deepEqual(
    ['12:00', '18:45', '18:48'].map(time => works('2027-01-02', time)),
    [false, false, true],
  );
  assert.deepEqual([works('2027-04-26', '12:00'), works('2027-04-26', '12:00', { whole: false })], [false, true]);
  const night = rule({ when: { kind: 'time', time: '22:30', days: 127 }, only: [workdays] });
  const { computer, pass, claims } = home(night, { from: Date.parse('2027-01-01T20:29:30Z') });
  const alone = computer();
  await pass(60, alone);
  assert.deepEqual([alone.steps, claims.map(({ state }) => state)], [[], ['skipped']]);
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
  function computer({
    rank = 0,
    reach = () => true,
    values = () => ({}),
    online = () => true,
    act = () => 'verified',
  } = {}) {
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
          return act(step);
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

test('before Shabbat a network that was down has twenty minutes to come back', async () => {
  const from = Date.parse('2027-01-01T12:40:00Z');
  const { computer, pass, claims } = home(rule({ when: shabbat }), { from });
  let up = false;
  const [first, second] = [computer({ reach: () => up }), computer({ rank: 1, reach: () => up })];
  await pass(15 * 60, first, second);
  assert.deepEqual(claims, []);
  up = true;
  await pass(120, first, second);
  assert.deepEqual([first.steps, second.steps], [[unit], []]);
  assert.deepEqual(claims[0], { at: '2027-01-01T14:46:00', state: 'running' });
});

test('before Shabbat a device that did not answer is tried again, and only that one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const from = Date.parse('2027-01-01T12:45:50Z');
  const { computer, pass, finished } = home(rule({ when: shabbat, do: [cool, clean] }), { from });
  let up = false;
  const act = ({ device }) => (device === unit || up ? 'verified' : 'unreachable');
  const one = computer({ reach: ({ device }) => device === unit, act });
  await pass(60, one);
  assert.deepEqual([one.steps, finished], [[unit, purifier], []]);
  for (up of [false, true]) {
    t.mock.timers.tick(60_000);
    await pass(60, one);
  }
  assert.deepEqual([one.steps, finished], [[unit, purifier, purifier, purifier], [['verified', 'verified']]]);
  // It gives up in time.
  const never = home(rule({ when: shabbat, do: [cool, clean] }), { from });
  const other = never.computer({ reach: ({ device }) => device === unit, act: act.bind(null) });
  up = false;
  for (let minute = 0; minute < 22; minute++) {
    await never.pass(60, other);
    t.mock.timers.tick(60_000);
  }
  await never.pass(5, other);
  assert.deepEqual(never.finished, [['verified', 'unreachable']]);
});

test('a rule of ten cameras asks two of them at a time', async () => {
  const cameras = Array.from({ length: 10 }, (_, n) => ({
    ...{ app: 'camera', device: String(n).repeat(24), name: 'Camera ' + n },
    set: n % 2 ? { nightShot: 'on' } : { detectPeople: false },
  }));
  const { computer, pass, finished } = home(rule({ do: [...cameras, cool] }));
  let now = 0;
  let most = 0;
  const act = async ({ app, device }) => {
    if (app !== 'camera') return 'sent';
    most = Math.max(most, ++now);
    await new Promise(resolve => setImmediate(resolve));
    now--;
    return device[0] === '3' ? 'rejected' : 'verified';
  };
  const one = computer({ act });
  await pass(640, one);
  assert.deepEqual([most, one.steps.length], [2, 11]);
  const expected = cameras.map((_, n) => (n === 3 ? 'rejected' : 'verified'));
  assert.deepEqual(finished, [[...expected, 'sent']]);
  assert.throws(() =>
    homeRule(rule({ do: Array.from({ length: 25 }, (_, n) => ({ ...clean, device: String(10000000 + n) })) })),
  );
});

test('a rule of a newer version is left to the computers that know it', async () => {
  const { computer, pass } = home({ ...rule(), when: { kind: 'sunset' } });
  const one = computer();
  await pass(5, one);
  assert.deepEqual([one.engine.view(), one.failures], [{ connected: true, rules: [] }, []]);
});

test('one light step and a filter reading survive validation without mixing absolute targets', () => {
  const step = { app: 'lighting', device: 'ceilb', name: 'Lamp', set: { main_brightness_step: -5 } };
  const when = {
    kind: 'state',
    app: 'aircare',
    device: purifier,
    name: 'Purifier',
    field: 'filterRemaining',
    op: 'below',
    value: 10,
    minutes: 2,
  };
  const input = rule({ when, do: [step] });
  assert.deepEqual(homeRule(input), input);
  for (const set of [
    { main_brightness_step: 0 },
    { main_brightness_step: 5, main_power: true },
    { main_kelvin_step: 50 },
  ])
    assert.throws(() => homeRule(rule({ do: [{ ...step, set }] })));
});
