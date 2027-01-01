import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { homeRule } from '../shared/contracts/home-rules.mts';
import { cookieNames } from '../hub/frontend/native-shortcut-contract.mts';
import { rulesDoor } from '../hub/rules-http.mts';
import {
  draftOfRule,
  draftOfSchedule,
  emptyDraft,
  joined,
  keeper,
  missing,
  returning,
  ruleOf,
  scheduleOf,
  tidy,
  told,
} from '../hub/frontend/rule-draft.ts';
import { scheduleItems, upcoming } from '../hub/frontend/schedule-list.ts';

const unit = '0123456789ab';
const purifier = '12345678';
const camera = 'c'.repeat(24);
const inner = 'd'.repeat(24);
const key = 'aaaaaaaa-1111-4111-8111-111111111111';
const listen = async (t, handler) => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
};

/** The applications of an example home, which remember every request, and the Hub before them. */
async function hub(t, routes) {
  const answers = { 'GET /': {}, ...routes };
  const sent = [];
  const app = await listen(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const url = new URL(req.url, 'http://app');
    const { method } = req;
    if (method !== 'GET') sent.push({ method, path: req.url, body: body ? JSON.parse(body) : null });
    const found = answers[method + ' ' + url.pathname];
    const [status, value] = typeof found === 'function' ? found(sent.at(-1)) : found ? [200, found] : [404, {}];
    res.writeHead(status, {
      'content-type': 'application/json',
      ...(status === 409 && { 'x-homehub-dispatch': 'none' }),
      'set-cookie': [...Object.values(cookieNames).map(name => name + '=x'), 'dreame_local=' + key],
    });
    res.end(JSON.stringify(value));
  });
  const calls = [];
  const names = ['climate', 'lighting', 'aircare', 'switcher', 'camera', 'dreame'];
  const ports = Object.fromEntries(names.map(name => [name, app]));
  let door;
  const port = await listen(t, (req, res) => {
    const url = new URL(req.url, 'http://hub');
    door(req, res, url).catch(() => res.writeHead(500).end('{}'));
  });
  const origin = 'http://127.0.0.1:' + port;
  door = rulesDoor(
    origin,
    ports,
    async (command, args) => (calls.push([command, ...args]), { result: 'saved' }),
    (res, status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)),
  );
  async function ask(path, body, headers = {}) {
    const response = await fetch(origin + '/api/v1/home-rules' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-homehub-client': 'home',
        ...(body !== undefined && { origin, 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() };
  }
  const step = (app, device, set, only = 'do') =>
    ask('/step', { app, device, set, only }, { 'x-homehub-client': 'rules', origin: '' }).then(
      ({ value }) => value.outcome,
    );
  return { ask, step, sent, calls };
}

const air = {
  'GET /api/overview': {
    devices: [
      { id: unit, name: 'Room', online: true, state: { power: 1, room: 26 }, capabilities: ['power', 'temperature'] },
    ],
  },
  'GET /api/schedules': [
    {
      ...{ id: 's1', name: 'Saturday', devices: [unit], enabled: true, kind: 'range', days: [5], editVersion: 'v7' },
      ...{ time: '08:00', end: '12:00', at: null, paused_until: null, next: 1_796_709_600 },
      action: { power: 1, mode: 1, temperature: 24, quiet: 2 },
    },
  ],
};

test('the Hub answers only the home page and its own supervisor, and only fixed addresses', async t => {
  const { ask, calls } = await hub(t, air);
  assert.equal((await ask('', undefined, { 'x-homehub-client': '' })).status, 403);
  assert.equal(
    (await ask('/' + key, { revision: 0, value: null }, { origin: 'https://elsewhere.example' })).status,
    403,
  );
  assert.equal((await ask('/step', { app: 'climate' })).status, 404);
  assert.equal((await ask('/camera/schedules')).status, 404);
  assert.equal((await ask('/climate/devices/' + camera)).status, 404);
  assert.equal((await ask('/' + key, { revision: 0, value: { name: 'x' } })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await ask('/' + key, { revision: 3, value: null })).status, 200);
  assert.deepEqual(calls, [['home-rule-change', key, '3', 'null']]);
});

test('the child lock of the robot is set beside its cleaning, and only when the robot reports it', async t => {
  const robot = '11111111-1111-4111-8111-111111111111';
  const session = deviceSettings => ({
    apiVersion: 1,
    csrf: key,
    snapshot: { device: { id: robot, name: 'Robot' }, connection: 'online', phase: 'docked', deviceSettings },
  });
  const routes = (settings, status = 'verified') => ({
    'GET /api/v1/session': session(settings),
    'POST /api/v1/commands': ({ body }) => [202, { id: body.id, status }],
  });
  const { step, sent, ask } = await hub(t, routes({ childLock: false }));
  const [offered] = (await ask('/dreame/devices')).value;
  assert.ok(offered.can.includes('childLock'), JSON.stringify(offered));
  assert.equal(await step('dreame', robot, { childLock: true }), 'verified');
  assert.deepEqual(
    sent.map(({ body }) => body.command),
    [{ kind: 'setting', setting: { kind: 'childLock', value: true } }],
  );
  assert.equal(await step('dreame', robot, { run: 'start', childLock: false }), 'verified');
  assert.deepEqual(
    sent.slice(1).map(({ body }) => body.command.kind),
    ['setting', 'start'],
  );
  const older = await hub(t, routes({}));
  assert.equal((await older.ask('/dreame/devices')).value[0].can.includes('childLock'), false);
  assert.equal(await older.step('dreame', robot, { childLock: true }), 'unsupported');
  assert.deepEqual(older.sent, []);
  const lock = { app: 'dreame', device: robot, name: 'Robot', set: { childLock: true } };
  const when = { kind: 'time', time: '20:00', days: 127 };
  const rule = homeRule({ name: 'Lock', enabled: true, when, only: [], do: [lock] });
  const draft = draftOfRule({ id: key, revision: 1, value: rule }, '2026-12-31');
  assert.deepEqual(homeRule(ruleOf(draft, () => 'Robot')).do, [lock]);
});

test('the supervisor is told what became of the schedules that the applications keep', async t => {
  const at = 1_796_709_600;
  const receipt = (status, more) => ({ schedule: 's1', name: 'Saturday', device: unit, time: at, status, ...more });
  const history = [
    receipt('verified'),
    receipt('failed'),
    receipt('canceled'),
    receipt('canceled', { unreached: true }),
    receipt('superseded'),
    receipt('unverified', { schedule: undefined, timer: true }),
    receipt('failed', { schedule: undefined }),
  ];
  const { ask } = await hub(t, { ...air, 'GET /api/schedules/history': history });
  const results = app => ask('/' + app + '/results', undefined, { 'x-homehub-client': 'rules' });
  const told = { id: 's1', title: 'Saturday', unit, device: 'Room', at: at * 1000 };
  assert.deepEqual((await results('climate')).value, {
    results: [
      { ...told, code: null },
      { ...told, code: 'rejected' },
      { ...told, code: 'unreachable' },
      { ...told, code: 'superseded' },
      { ...told, id: 'timer ' + unit, code: 'unconfirmed' },
    ],
    expected: [],
  });
  // Every computer has this one, and it ends after midnight.
  const night = { ...air['GET /api/schedules'][0], source: 'shared', days: [5], time: '23:00', end: '01:30' };
  const home = async row =>
    (
      await (
        await hub(t, { ...air, 'GET /api/schedules': [row], 'GET /api/schedules/history': [] })
      ).ask('/climate/results', undefined, { 'x-homehub-client': 'rules' })
    ).value.expected;
  assert.deepEqual(await home(night), [
    {
      ...{ id: 's1', title: 'Saturday', version: 'v7', devices: [{ unit, device: 'Room' }] },
      when: [
        { kind: 'time', time: '23:00', days: 64 },
        { kind: 'time', time: '01:30', days: 1 },
      ],
    },
  ]);
  for (const change of [{ source: 'pending' }, { enabled: false }, { skipping: true }, { paused_until: '2027-02-01' }])
    assert.deepEqual(await home({ ...night, ...change }), []);
  assert.equal((await ask('/climate/results')).status, 404);
  assert.equal((await results('switcher')).status, 404);

  const value = { name: 'Night', device: purifier, model: 'm', enabled: true, minute: 1320, days: 127 };
  const kept = (last, more) => ({ id: key, revision: 2, editId: 'e', value: { ...value, ...more }, last });
  const purifiers = async row => {
    const home = await hub(t, {
      'GET /api/devices': { devices: [{ id: purifier, name: 'Purifier', model: 'm' }] },
      'GET /api/schedules': { schedules: [row] },
    });
    return (await home.ask('/aircare/results', undefined, { 'x-homehub-client': 'rules' })).value;
  };
  const late = await purifiers(kept({ at: at * 1000, outcome: 'unknown' }));
  assert.deepEqual(late.results, [
    { id: key, title: 'Night', unit: purifier, device: 'Purifier', at: at * 1000, code: 'unconfirmed' },
  ]);
  assert.deepEqual(late.expected[0].when, [{ kind: 'time', time: '22:00', days: 127 }]);
  assert.equal(late.expected[0].last, at * 1000);
  // A command that was just sent may still be confirmed, and a schedule that is off owes nothing.
  const fresh = await purifiers(kept({ at: Date.now(), outcome: 'unknown' }, { enabled: false }));
  assert.deepEqual(fresh, { results: [], expected: [] });
});

test('a schedule of the air conditioners is read, changed and created where it is kept', async t => {
  const answers = { ...air };
  for (const entry of ['POST /api/schedules', 'PATCH /api/schedules/s1', 'DELETE /api/schedules/s1'])
    answers[entry] = { ok: true };
  const { ask, sent } = await hub(t, answers);
  const [shown] = (await ask('/climate/schedules')).value;
  assert.deepEqual(shown.when, { time: '08:00', days: 64 });
  assert.deepEqual(shown.set, { power: true, mode: 1, temperature: 24, quiet: true });
  assert.deepEqual([shown.end, shown.version, shown.manage], ['12:00', 'v7', 'all']);
  const of = { id: 's1', device: unit, version: 'v7' };
  const draft = draftOfSchedule(shown, '2026-12-31');
  assert.equal(keeper(draft), 'climate');
  const value = scheduleOf({ ...draft, time: '09:00' }, () => 'Room');
  for (const change of [
    { do: 'edit', ...of, value },
    { do: 'enable', ...of, enabled: false },
    { do: 'create', key, value },
    { do: 'delete', ...of },
  ])
    assert.deepEqual((await ask('/climate/schedules', change)).value, { result: 'saved' });
  const [edit, enable, create, remove] = sent;
  assert.equal(edit.path, '/api/schedules/s1?expected=v7');
  assert.deepEqual([edit.body.kind, edit.body.days, edit.body.time, edit.body.end], ['range', [5], '09:00', '12:00']);
  assert.deepEqual(edit.body.action, { power: 1, mode: 1, temperature: 24, quiet: 2 });
  assert.deepEqual([enable.body.enabled, enable.body.time, 'editVersion' in enable.body], [false, '08:00', false]);
  assert.equal(create.path, '/api/schedules?mutation=' + key);
  assert.deepEqual([remove.method, remove.path], ['DELETE', '/api/schedules/s1?expected=v7']);
});

test('a refusal of the application is told with its reason, and a lost answer is not sent again', async t => {
  let status = 409;
  const reply = () => [status, { detail: 'scheduleConflict' }];
  const { ask, sent } = await hub(t, { ...air, 'DELETE /api/schedules/s1': reply });
  const change = { do: 'delete', id: 's1', device: unit, version: 'v1' };
  assert.deepEqual((await ask('/climate/schedules', change)).value, { result: 'refused', reason: 'scheduleConflict' });
  status = 503;
  assert.deepEqual((await ask('/climate/schedules', change)).value, { result: 'unknown' });
  assert.equal(sent.length, 2);
  assert.equal((await ask('/climate/schedules', { ...change, id: '../devices' })).status, 400);
});

test('the purifier and the switch keep what the home page writes in their own form', async t => {
  const row = { device: purifier, model: 'm', name: 'Night', minute: 1410, days: 127, power: true, enabled: true };
  const { ask, sent } = await hub(t, {
    'GET /api/devices': {
      devices: [
        { id: purifier, name: 'Purifier', model: 'm', availability: 'online', controls: ['power'], values: {} },
        { id: 'plug', name: 'Plug', online: true, power: true, state: 'off', schedules: true },
      ],
    },
    'GET /api/schedules': { schedules: [{ id: key, revision: 4, editId: null, value: row }] },
    'POST /api/schedules': { schedules: [] },
    'GET /api/devices/plug/schedules': { revision: 'r1', items: [] },
    'POST /api/devices/plug/schedules': { items: [] },
  });
  const [night] = (await ask('/aircare/schedules')).value;
  assert.deepEqual([night.when, night.set, night.version], [{ time: '23:30', days: 127 }, { power: true }, '4:']);
  const value = {
    ...{ title: 'Guests', devices: [purifier], enabled: true, when: { time: '16:05', date: '2026-12-05' } },
    set: { power: true, mode: 2, favoriteLevel: 7 },
  };
  assert.deepEqual((await ask('/aircare/schedules', { do: 'create', key, value })).value, { result: 'saved' });
  assert.deepEqual(sent[0].body, {
    ...{ id: key, revision: 0, editId: null },
    value: {
      ...{ device: purifier, model: 'm', name: 'Guests', minute: 965, date: '2026-12-05', days: 64, enabled: true },
      ...{ power: true, settings: { mode: 2, field: 'favoriteLevel', value: 7 } },
    },
  });
  const timer = { title: 'Urn', devices: ['plug'], enabled: true, when: { time: '06:00', days: 1 }, end: '06:30' };
  await ask('/switcher/schedules', { do: 'create', key, value: { ...timer, set: { power: true } } });
  assert.deepEqual(sent[1].body, { revision: 'r1', start: '06:00', end: '06:30', days: [6] });
});

test('a step is sent once, only to a device that answers and can do it', async t => {
  let lost = false;
  let state = 'verified';
  const outcome = () => ({ outcome: { state, code: 'code', retryable: false } });
  const { step, sent } = await hub(t, {
    ...air,
    [`PATCH /api/devices/${unit}/state`]: () => (lost ? [502, {}] : [200, outcome()]),
  });
  assert.equal(await step('climate', unit, { power: true, temperature: 24 }, 'check'), 'verified');
  assert.equal(await step('climate', 'ffffffffffff', { power: true }), 'unreachable');
  assert.equal(await step('climate', unit, { sleep: true }), 'unsupported');
  assert.deepEqual(sent, []);
  assert.equal(await step('climate', unit, { power: true, temperature: 24 }), 'verified');
  assert.deepEqual(sent.at(-1).body, { power: 1, temperature: 24 });
  lost = true;
  assert.equal(await step('climate', unit, { power: false }), 'unconfirmed');
  assert.equal(sent.length, 2);
  lost = false;
  const words = { acknowledged: 'sent', partial: 'unconfirmed', uncertain: 'unconfirmed', rejected: 'rejected' };
  for (state of Object.keys(words)) assert.equal(await step('climate', unit, { power: false }), words[state]);
});

test('a camera takes the name of a choice in its own numbers, and only what differs from now', async t => {
  const values = { humanTracking: false, nightShot: 3, indicatorLight: true };
  const nightShot = [
    { value: 1, label: 'off' },
    { value: 2, label: 'on' },
    { value: 3, label: 'automatic' },
  ];
  const report = () => [200, { values: { ...values }, writable: Object.keys(values), options: { nightShot } }];
  const { ask, step, sent } = await hub(t, {
    'GET /api/cameras/rule-targets': [{ id: inner, key: camera, name: 'Yard', power: true, settings: true }],
    [`GET /api/devices/${inner}/settings`]: report,
    [`POST /api/devices/${inner}/settings`]: ({ body }) => {
      values[body.setting] = body.on ?? body.value;
      return [200, { values: { [body.setting]: values[body.setting] }, writable: [body.setting] }];
    },
  });
  const shown = (await ask('/camera/settings/' + camera)).value;
  assert.deepEqual(shown[1], { field: 'nightShot', value: 'automatic', choices: ['off', 'on', 'automatic'] });
  const set = { humanTracking: true, nightShot: 'on', indicatorLight: true };
  assert.equal(await step('camera', camera, set, 'check'), 'verified');
  assert.deepEqual(sent, []);
  assert.equal(await step('camera', camera, set), 'verified');
  assert.deepEqual(
    sent.map(({ body }) => body),
    [
      { setting: 'humanTracking', expected: false, on: true },
      { setting: 'nightShot', expected: 3, value: 2 },
    ],
  );
  assert.equal(await step('camera', camera, { hdrMode: 'on' }), 'unsupported');
});

test('a camera that is busy with somebody else is asked again, and one that never answered was told nothing', async t => {
  const verifiedAt = new Date().toISOString();
  let busy = 2;
  let on = true;
  const { step, sent } = await hub(t, {
    'GET /api/cameras/rule-targets': [{ id: inner, key: camera, name: 'Yard', power: true, settings: true }],
    [`GET /api/devices/${inner}/power`]: () =>
      busy < 0
        ? [502, { error: 'cameraOffline' }]
        : busy--
          ? [429, { error: 'cameraBusy' }]
          : [200, { on, verifiedAt }],
    [`POST /api/devices/${inner}/power`]: ({ body }) => [200, { on: (on = body.on), verifiedAt }],
  });
  assert.equal(await step('camera', camera, { power: false }), 'verified');
  assert.equal(sent.length, 1);
  assert.equal(busy, -1);
  assert.equal(await step('camera', camera, { power: true }), 'unreachable');
  assert.equal(sent.length, 1);
});

const name = () => 'Device';
const draft = change => ({ ...emptyDraft('2026-12-31'), ...change });
const action = (app, set, ...devices) => ({ app, targets: devices.map(device => ({ device, set })) });

test('what an application can keep by itself is saved there, and anything more is a rule', () => {
  const on = action('climate', { power: true }, unit);
  assert.equal(keeper(draft({ actions: [on] })), 'climate');
  assert.equal(keeper(draft({ actions: [on], only: [{ kind: 'hours', from: '08:00', to: '09:00' }] })), null);
  assert.equal(keeper(draft({ actions: [on, action('aircare', { power: true }, purifier)] })), null);
  assert.equal(keeper(draft({ actions: [on], repeat: 'state' })), null);
  assert.equal(keeper(draft({ actions: [action('aircare', { power: true, sound: false }, purifier)] })), null);
  // A switch keeps only pairs of hours.
  assert.equal(keeper(draft({ actions: [action('switcher', { power: true }, 'plug')] })), null);
  assert.equal(keeper(draft({ actions: [action('switcher', { power: true }, 'plug')], end: '21:00' })), 'switcher');
  assert.equal(keeper(draft({ actions: [action('camera', { power: false }, camera)] })), null);
  assert.deepEqual(tidy('climate', { power: false, temperature: 24 }), { power: false });
  assert.deepEqual(tidy('aircare', { power: true, mode: 0, fanLevel: 2 }), { power: true, mode: 0 });
});

test('the editor names what is missing, and a rule comes back from it as it was', () => {
  const night = draft({ actions: [action('camera', { humanTracking: true }, camera, inner)] });
  assert.equal(missing(night, '2026-12-31', name), null);
  for (const change of [
    { days: 0 },
    { time: '' },
    { actions: [] },
    { repeat: 'date', date: '2026-12-30' },
    { repeat: 'state' },
    { only: [{ kind: 'state' }] },
    { actions: [{ app: 'camera', targets: [{ device: camera, set: {}, joining: true }] }] },
  ])
    assert.ok(missing({ ...night, ...change }, '2026-12-31', name), JSON.stringify(change));
  const value = ruleOf({ ...night, title: 'Night' }, name);
  assert.deepEqual(homeRule(value), value);
  assert.deepEqual(ruleOf(draftOfRule({ id: key, revision: 1, value }, '2026-12-31'), name), value);
});

test('one schedule tells every camera what it has, and each may be told something else', () => {
  const night = ['off', 'on'];
  const yard = { can: ['humanTracking', 'detectPeople', 'nightShot'], choices: { nightShot: [...night, 'automatic'] } };
  const room = { can: ['nightShot'], choices: { nightShot: night } };
  const of = (device, set, offer) => ({ device, set, offer });
  // A setting goes to the cameras that have it, and a value to those that take it.
  assert.deepEqual(told('camera', { device: camera, set: {} }, yard, 'detectPeople', false).set, {
    detectPeople: false,
  });
  assert.deepEqual(told('camera', { device: inner, set: {} }, room, 'detectPeople', false).set, {});
  assert.deepEqual(told('camera', { device: inner, set: {} }, room, 'nightShot', 'automatic').set, {});
  // A camera that joins takes over what all the others were told, as far as it has it.
  const first = of(camera, { detectPeople: false, nightShot: 'on' }, yard);
  assert.deepEqual(joined('camera', [first], room), { nightShot: 'on' });
  assert.deepEqual(joined('camera', [first, of(inner, { nightShot: 'off' }, room)], yard), { detectPeople: false });
  assert.deepEqual(
    [joined('camera', [], yard), joined('climate', [], { can: ['power'], choices: {} })],
    [{}, { power: true }],
  );

  const targets = [
    { device: camera, set: { detectPeople: false, humanTracking: false } },
    { device: inner, set: { nightShot: 'off' } },
  ];
  const both = draft({ title: 'Cameras', actions: [{ app: 'camera', targets }] });
  assert.equal(missing(both, '2026-12-31', name), null);
  const value = ruleOf(both, name);
  assert.deepEqual(
    value.do.map(({ device, set }) => ({ device, set })),
    targets,
  );
  assert.deepEqual(draftOfRule({ id: key, revision: 1, value }, '2026-12-31').actions, both.actions);
  // Who is told nothing is named.
  const idle = { app: 'camera', targets: [targets[0], { device: inner, set: {} }] };
  assert.match(
    missing({ ...both, actions: [idle] }, '2026-12-31', (_, id) => 'Name ' + id),
    new RegExp('Name ' + inner),
  );
  // An application keeps one thing for all its devices, so different things are a rule.
  const units = [
    { device: unit, set: { power: true, sleep: true } },
    { device: 'ffffffffffff', set: { power: true } },
  ];
  assert.equal(keeper(draft({ actions: [{ app: 'climate', targets: units }] })), null);
  assert.equal(keeper(draft({ actions: [action('climate', { power: true }, unit, 'ffffffffffff')] })), 'climate');
});

test('what is turned off before Shabbat is offered to be turned on after it', () => {
  const set = { humanTracking: false, nightShot: 'off' };
  const { rest: offered } = emptyDraft('2026-12-31');
  assert.deepEqual([offered.place, offered.minutes, returning(draft({})).rest.minutes], ['bnei-brak', 150, 150]);
  const rest = { ...offered, minutes: 120, place: 'jerusalem' };
  const before = draft({ repeat: 'rest', rest, title: 'Shabbat', actions: [action('camera', set, camera)] });
  assert.equal(keeper({ ...before, actions: [action('climate', { power: false }, unit)] }), null);
  assert.equal(missing(before, '2026-12-31', name), null);
  const value = ruleOf(before, name);
  assert.deepEqual(value.when, { kind: 'rest', ...before.rest });
  assert.deepEqual(ruleOf(draftOfRule({ id: key, revision: 1, value }, '2026-12-31'), name), value);
  const after = returning({ ...before, rest: { ...before.rest, minutes: 30 } });
  assert.deepEqual([after.title, after.rest.edge, after.rest.minutes], ['', 'after', 60]);
  assert.deepEqual(after.actions[0].targets[0].set, { humanTracking: true, nightShot: 'off' });
  const cold = returning({ ...before, actions: [action('climate', { power: true, temperature: 24 }, unit)] });
  assert.deepEqual(cold.actions[0].targets[0].set, { power: false });
  // The card and the coming hours tell the moment and its name.
  const now = Date.parse('2027-01-01T08:00:00Z');
  const items = scheduleItems([], [{ id: key, revision: 1, value }], name, now);
  assert.equal(items[0].occasion, 'ערב שבת');
  assert.deepEqual(
    upcoming(items, now).today.map(({ time }) => time),
    ['14:46'],
  );
  assert.equal(
    scheduleItems([], [{ id: key, revision: 1, value: { ...value, enabled: false } }], name, now)[0].next,
    null,
  );
  // Turning on an air conditioner every Shabbat stays with the air conditioners, and nothing is left out unasked.
  const weekly = draft({ days: 64, time: '08:00', actions: [action('climate', { power: true }, unit)] });
  assert.deepEqual(
    [weekly.only, keeper(weekly), scheduleOf(weekly, name).when],
    [[], 'climate', { time: '08:00', days: 64 }],
  );
  const daily = ruleOf(draft({ time: '22:30', actions: before.actions }), name);
  const every = upcoming(scheduleItems([], [{ id: key, revision: 1, value: daily }], name, now), now);
  assert.deepEqual([daily.only, every.today.length, every.tomorrow.length], [[], 1, 1]);
  // A daily rule that leaves out Shabbat is not promised for its evening.
  const { of, whole, place } = before.rest;
  const only = [{ kind: 'workdays', before: 120, after: 120, of, whole, place }];
  const night = ruleOf(draft({ time: '22:30', only, actions: before.actions }), name);
  const coming = upcoming(scheduleItems([], [{ id: key, revision: 1, value: night }], name, now), now);
  assert.deepEqual([coming.today.length, coming.tomorrow.length], [0, 1]);
});

test('the coming hours show every occurrence of today and tomorrow, and promise nothing that was stopped', () => {
  const now = Date.parse('2026-12-31T10:00:00Z');
  const schedule = {
    ...{ app: 'aircare', id: 'a', title: 'Night', devices: [purifier], enabled: true, next: null, manage: 'all' },
    ...{ when: { time: '23:30', days: 127 }, set: { power: true }, version: '1:' },
  };
  const rows = [
    schedule,
    { ...schedule, id: 'b', enabled: false },
    { ...schedule, id: 'c', when: { time: '08:00', date: '2026-12-01' } },
    // An application that counts by itself has a pause that only it knows.
    { ...schedule, app: 'climate', id: 'd', devices: [unit], next: null },
  ];
  const items = scheduleItems(rows, [], name, now);
  assert.deepEqual([items.at(-1).over, items.length], [true, 4]);
  const soon = upcoming(items, now);
  assert.deepEqual(
    [soon.today, soon.tomorrow].map(day => day.map(({ time, item }) => time + item.key)),
    [['23:30aircare/12345678/a'], ['23:30aircare/12345678/a']],
  );
});

test('one camera rule checks the selected fields together and never accepts partial evidence', async t => {
  const set = { detectPeople: false, surveillance: false, humanTracking: false };
  let complete = true;
  let offline = false;
  const { step, sent } = await hub(t, {
    'GET /api/cameras/rule-targets': [{ id: inner, key: camera, name: 'Yard', settings: true, detectionBatch: 1 }],
    [`POST /api/devices/${inner}/settings`]: () =>
      offline
        ? [503, { error: 'cameraDetectionNotSent' }]
        : [200, { values: complete ? set : { detectPeople: false }, writable: Object.keys(set) }],
  });
  assert.equal(await step('camera', camera, set, 'check'), 'verified');
  assert.equal(await step('camera', camera, set), 'verified');
  complete = false;
  assert.equal(await step('camera', camera, set), 'unconfirmed');
  offline = true;
  assert.equal(await step('camera', camera, set), 'unreachable');
  assert.deepEqual(
    sent.map(s => s.body),
    ['check', 'do', 'do', 'do'].map(expected => ({ setting: 'ruleDetection', expected, value: set })),
  );
});
