import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncAircareSchedules } from '../../platform/cluster/aircare-schedules.mts';

test('AirCare schedule occurrences use one cloud admission and never replay a lost response', async t => {
  const dirs = await Promise.all([1, 2, 3].map(() => mkdtemp(join(tmpdir(), 'hh-aircare-'))));
  t.after(() => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))));
  const id = randomUUID(),
    home = randomUUID(),
    origin = 'https://project.supabase.co';
  const value = {
    device: '12345678',
    model: 'zhimi.airp.mb5',
    name: 'Morning',
    days: 127,
    minute: 480,
    power: true,
    enabled: true,
  };
  const rows = {};
  const admitted = new Set(),
    commands = [],
    finished = [];
  let clock = Date.parse('2026-12-20T06:00:01Z'),
    lose = false;
  const api = {
    origin,
    home,
    async aircareSchedules() {
      return { serverNow: clock, items: structuredClone(rows) };
    },
    async changeAircareSchedule(key, input, expected) {
      if ((rows[key]?.revision ?? 0) !== expected) return { conflict: true, row: rows[key] ?? null };
      rows[key] = { value: input, revision: expected + 1 };
      return { conflict: false, row: rows[key] };
    },
    async claimAircareSchedule(key, revision, device, model) {
      assert.equal(key, id);
      assert.equal(revision, 1);
      assert.equal(model, value.model);
      if (admitted.has(clock)) return null;
      admitted.add(clock);
      if (lose) throw new Error('lost reply after commit');
      return { permit: randomUUID(), device, power: value.power, remainingMs: 11000 };
    },
    async finishAircareSchedule(permit, outcome) {
      finished.push({ permit, outcome });
    },
  };
  const local = (ready = true) => ({
    async devices() {
      return {
        devices: [
          { id: value.device, model: value.model, availability: ready ? 'online' : 'offline', controls: ['power'] },
        ],
      };
    },
    async power(device, power) {
      commands.push({ device, power });
      return { outcome: { state: 'verified' } };
    },
  });
  await syncAircareSchedules(dirs[0], api, local());
  await writeFile(
    join(dirs[0], 'aircare-schedule-edits.json'),
    JSON.stringify({
      [id]: {
        value,
        editId: randomUUID(),
        editScope: JSON.stringify([origin, home]),
        baseRevision: 0,
        priorEdit: null,
      },
    }),
  );
  await syncAircareSchedules(dirs[0], api, local(false));
  assert.equal(commands.length, 0);
  await Promise.all(dirs.slice(1).map(dir => syncAircareSchedules(dir, api, local())));
  assert.deepEqual(commands, [{ device: value.device, power: true }]);
  assert.equal(finished[0].outcome, 'verified');
  const remote = JSON.parse(await readFile(join(dirs[2], 'aircare-schedule-cloud.json'), 'utf8'));
  assert.equal(remote.items[id].value.name, 'Morning');
  clock += 86400000;
  lose = true;
  await syncAircareSchedules(dirs[0], api, local());
  await syncAircareSchedules(dirs[1], api, local());
  assert.equal(commands.length, 1);
  clock += 30000;
  await syncAircareSchedules(dirs[2], api, local());
  assert.equal(admitted.size, 2);
});

test('only a compatible local executor consumes an extended schedule, using the exact admitted settings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-aircare-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = randomUUID(),
    home = randomUUID(),
    origin = 'https://project.supabase.co';
  const settings = { mode: 2, field: 'favoriteLevel', value: 7 };
  const value = {
    device: '12345678',
    model: 'zhimi.airp.mb5',
    name: 'Morning',
    days: 127,
    minute: 480,
    power: true,
    enabled: true,
    settings,
  };
  let claims = 0,
    executed = 0;
  const outcomes = [];
  const api = {
    origin,
    home,
    async aircareSchedules() {
      return { serverNow: Date.parse('2026-12-20T06:00:01Z'), items: { [id]: { value, revision: 1 } } };
    },
    async claimAircareSchedule() {
      claims++;
      return { permit: randomUUID(), device: value.device, power: true, settings, remainingMs: 11000 };
    },
    async finishAircareSchedule(_, outcome) {
      outcomes.push(outcome);
    },
  };
  const local = {
    async devices() {
      return {
        scheduleProtocol: 1,
        devices: [{ id: value.device, model: value.model, availability: 'online', controls: ['power', 'mode'] }],
      };
    },
    async power() {
      assert.fail('Extended plans cannot dispatch only power');
    },
    async scheduled(device, configuration) {
      assert.equal(device, value.device);
      assert.deepEqual(configuration, settings);
      executed++;
      return { outcome: { state: 'partial' } };
    },
  };
  await syncAircareSchedules(directory, api, local);
  assert.equal(claims, 0);
  const projection = JSON.parse(await readFile(join(directory, 'aircare-schedule-cloud.json'), 'utf8'));
  assert.deepEqual(projection.items, {});
  const devices = await local.devices();
  devices.scheduleProtocol = 2;
  await syncAircareSchedules(directory, api, { ...local, devices: async () => devices });
  assert.equal(claims, 1);
  assert.equal(executed, 1);
  assert.deepEqual(outcomes, ['partial']);
});
test('a dated condition uses only fresh measurements and is not repeated weekly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-condition-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID(),
    now = Date.parse('2026-12-20T06:00:01Z');
  const value = {
    device: '12345678',
    model: 'zhimi.airp.mb5',
    name: 'Morning',
    days: 1,
    minute: 480,
    date: '2026-12-20',
    sensor: '87654321',
    threshold: 40,
    power: true,
    enabled: true,
  };
  let writes = 0,
    claims = 0;
  const api = {
    origin: 'https://project.supabase.co',
    home: randomUUID(),
    aircareSchedules: async () => ({ serverNow: now, dated: true, items: { [id]: { value, revision: 1 } } }),
    claimAircareSchedule: async (a, b, c, d, sample) => {
      claims++;
      assert.equal(sample.pm25, 40);
      return { permit: randomUUID(), device: value.device, power: true, remainingMs: 9000 };
    },
    finishAircareSchedule: async () => {},
  };
  const sensor = { id: value.sensor, availability: 'online', checkedAt: now / 1000 - 80, values: { pm25: 40 } };
  const local = {
    devices: async () => ({
      dated: true,
      scheduleProtocol: 2,
      devices: [sensor, { id: value.device, model: value.model, controls: ['power'], availability: 'online' }],
    }),
    power: async () => {
      writes++;
      return { outcome: { state: 'verified' } };
    },
  };
  const run = () => syncAircareSchedules(dir, api, local);
  await run();
  sensor.checkedAt = now / 1000;
  sensor.values.pm25 = 39;
  await run();
  sensor.values.pm25 = 40;
  await run();
  value.date = '2026-12-27';
  await run();
  assert.deepEqual([claims, writes], [1, 1]);
});
