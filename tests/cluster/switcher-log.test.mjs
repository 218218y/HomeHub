import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncSwitcherLog } from '../../platform/cluster/switcher-log-replica.mts';

const line = (at, changes) => ({
  id: randomUUID(),
  device: 'a'.repeat(24),
  name: 'דוד',
  action: 'on',
  result: 'observed',
  at,
  cause: 'person',
  seconds: null,
  ...changes,
});

test('one question adds the lines of this computer and brings only what came after the last one', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-switcher-log-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const [origin, home, computer] = ['https://project.supabase.co', randomUUID(), randomUUID()];
  const scope = JSON.stringify([origin, home]);
  const log = [{ ...line(2_000), computer, place: 'home' }];
  const asked = [];
  const api = {
    origin,
    home,
    async syncSwitcherLog(after, events) {
      asked.push([after, events.map(({ id }) => id)]);
      for (const event of events) log.push({ ...event, computer: randomUUID(), place: 'this' });
      return { cursor: log.length, rows: log.slice(after) };
    },
  };
  const file = join(folder, 'switcher-log-cloud.json');
  const saved = async () => JSON.parse(await readFile(file, 'utf8'));
  const offer = body => writeFile(join(folder, 'switcher-log-outbox.json'), JSON.stringify(body));

  const mine = line(1_000);
  await offer({ scope: 'another home', events: [mine] });
  await syncSwitcherLog(folder, api, 1);
  assert.deepEqual(await saved(), { format: 1, scope, rank: 1, cursor: 1, rows: [log[0]] });

  await offer({ scope, events: [mine] });
  await syncSwitcherLog(folder, api, 1);
  assert.deepEqual((await saved()).rows, [log[0], log[1]], 'the newest line stands first');
  const { mtimeMs } = await stat(file);
  await syncSwitcherLog(folder, api, 1);
  assert.deepEqual(asked, [
    [0, []],
    [1, [mine.id]],
    [2, []],
  ]);
  assert.equal((await stat(file)).mtimeMs, mtimeMs, 'an answer without news leaves the file alone');

  for (let index = 0; index < 1100; index++) log.push({ ...line(10_000 + index), computer, place: 'other' });
  await syncSwitcherLog(folder, api, 1);
  const { rows, cursor } = await saved();
  assert.deepEqual([rows.length, rows[0].at, rows.at(-1).at, cursor], [1000, 11_099, 10_100, 1102]);

  for (const wrong of [
    { id: 'x' },
    { device: 'plug' },
    { action: 'On!' },
    { at: '1' },
    { seconds: -1 },
    { place: 'x' },
  ]) {
    log.push({ ...line(5_000), computer, place: 'home', ...wrong });
    await assert.rejects(syncSwitcherLog(folder, api, 1), /Invalid Switcher log line/);
    log.pop();
  }

  const elsewhere = { ...api, home: randomUUID(), syncSwitcherLog: async after => ({ cursor: after, rows: [] }) };
  await syncSwitcherLog(folder, elsewhere, 0);
  assert.deepEqual((await saved()).rows, [], 'the log of a former home is not carried into another');
});
