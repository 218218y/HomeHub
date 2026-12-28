// One log for all components. What reaches the file is checked here, not in each application.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { ActivityLog, fileLimit, parseActivity, parseActivityLine } from '../platform/activity-log.mts';
import { expectExit, observeProcess } from '../platform/diagnostics.mts';
import { routeName } from '../shared/node/request-log.mts';

const request = '0123456789abcdef0123456789abcdef';
const entry = { level: 'info', action: 'POST /api/v1/commands', code: 'http202' };
const settled = () => new Promise(resolve => setImmediate(resolve));

function memory() {
  const files = [''];
  return {
    files,
    storage: {
      size: async () => files[0].length,
      append: async text => {
        files[0] += text;
      },
      rotate: async () => {
        files.unshift('');
        files.length = Math.min(files.length, 4);
      },
      read: async () => files.toReversed(),
    },
  };
}

test('a line keeps fixed names, codes and identifiers and drops every other field', () => {
  assert.deepEqual(
    parseActivity({
      ...entry,
      request,
      run: '6F9619FF-8B86-4D01-B42D-00CF4FC964FF',
      ms: 12,
      password: 'secret',
      at: 'forged',
      component: 'platform',
    }),
    { ...entry, request, run: '6f9619ff8b864d01b42d00cf4fc964ff', ms: 12 },
  );
  assert.deepEqual(parseActivity({ ...entry, request: 'my name', run: 7, ms: -1, where: 'C:/Users/me/a.py:4' }), entry);
  const where = 'local_home.json_files.read:28';
  assert.deepEqual(parseActivity({ ...entry, where }), { ...entry, where });
});

test('free text cannot enter the log through any field or a damaged line', () => {
  for (const value of [
    null,
    'text',
    {},
    { ...entry, level: 'debug' },
    { ...entry, action: 'could not reach 192.168.1.5' },
    { ...entry, action: 'POST /x?token=secret' },
    { ...entry, action: 'a\nb' },
    { ...entry, code: 'access denied' },
    { ...entry, code: 5 },
  ]) {
    assert.equal(parseActivity(value), null, JSON.stringify(value));
  }
  assert.equal(parseActivityLine('{"level":'), null);
  assert.equal(parseActivityLine(JSON.stringify({ ...entry, padding: 'x'.repeat(1100) })), null);
});

test('route names keep fixed words only, by the cases that every language shares', async () => {
  for (const [path, name] of JSON.parse(
    await readFile(new URL('fixtures/activity-routes.json', import.meta.url), 'utf8'),
  )) {
    assert.equal(routeName(path), name, path);
  }
  assert.equal(routeName('/api/devices?key=secret#part'), '/api/devices');
});

test('Platform stamps the time and component, and keeps the order of a burst of writers', async () => {
  const { files, storage } = memory();
  const log = new ActivityLog(storage, undefined, () => Date.UTC(2026, 11, 23));
  for (const component of ['gateway', 'hub', 'dreame'])
    log.record(component, { ...entry, request, component: 'forged' });
  await log.flush();
  assert.deepEqual(
    files[0]
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line)),
    ['gateway', 'hub', 'dreame'].map(component => ({ at: '2026-12-23T00:00:00.000Z', component, ...entry, request })),
  );
  assert.equal((await log.entries()).length, 3);
});

test('an action that repeats many times a second is counted and not written each time', async () => {
  const { files, storage } = memory();
  const clock = { now: 0 };
  const log = new ActivityLog(storage, undefined, () => clock.now);
  for (let index = 0; index < 300; index++) log.record('dreame', entry);
  log.record('dreame', { ...entry, code: 'http503', level: 'error' });
  clock.now = 10_000;
  log.record('dreame', entry);
  await log.flush();
  const lines = files[0]
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(lines.length, 22);
  assert.equal(lines[20].code, 'http503', 'a different result is never hidden by the burst');
  assert.equal(lines[21].skipped, 280);
});

test('the log stays within its files and drops the oldest one', async () => {
  const { files, storage } = memory();
  const clock = { now: 0 };
  const log = new ActivityLog(storage, undefined, () => clock.now);
  files[0] = 'x'.repeat(fileLimit);
  log.record('hub', entry);
  await log.flush();
  assert.equal(files.length, 2);
  assert.equal(files[0].trimEnd().split('\n').length, 1);
  assert.equal((await log.entries()).length, 1, 'an unreadable line is skipped');
});

test('a full disk loses no line that fits in memory, is reported, and never reaches the caller', async () => {
  const { files, storage } = memory();
  const outcomes = [];
  let full = true;
  const append = storage.append;
  storage.append = async text => {
    if (full) throw Object.assign(new Error('private path'), { code: 'ENOSPC' });
    return append(text);
  };
  const log = new ActivityLog(storage, error => outcomes.push(error?.code));
  log.record('hub', entry);
  await log.flush();
  log.record('camera', entry);
  await log.flush();
  assert.deepEqual(outcomes, ['ENOSPC', 'ENOSPC']);
  full = false;
  log.record('climate', entry);
  await log.flush();
  assert.deepEqual(
    files[0]
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line).component),
    ['hub', 'camera', 'climate'],
  );
  assert.equal(outcomes.at(-1), undefined);
});

test('reporting a failed write through the log itself does not loop', async () => {
  const { storage } = memory();
  let attempts = 0;
  storage.append = async () => {
    attempts++;
    throw new Error('denied');
  };
  const log = new ActivityLog(storage, error => {
    if (error && attempts < 50) log.record('platform', { level: 'error', action: 'activity-log', code: 'unknown' });
  });
  log.record('hub', entry);
  await log.flush();
  await settled();
  assert.equal(attempts, 1);
});

test('a Node application logs one line for an action, none for a read, and passes the ID on', async () => {
  const module = new URL('../shared/node/request-log.mts', import.meta.url);
  const script = `
    import { createServer } from 'node:http';
    import { observeRequest, traceHeaders } from ${JSON.stringify(module.href)};
    const server = createServer((req, res) => observeRequest(req, res, async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      if (req.url === '/broken') return res.destroy();
      res.writeHead(req.url === '/refused' ? 403 : 200).end(JSON.stringify(traceHeaders()));
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const seen = [];
    const send = async (path, method, id) => {
      const reply = await fetch(url + path, { method, headers: id ? { 'x-homehub-request': id } : {} });
      seen.push([reply.headers.get('x-homehub-request'), await reply.json()]);
    };
    await send('/api/devices', 'GET', '${request}');
    await send('/api/devices/77?key=secret', 'POST', '${request}');
    await send('/refused', 'DELETE', 'forged id');
    await fetch(url + '/broken', { method: 'POST' }).catch(() => {});
    server.close();
    console.log('seen ' + JSON.stringify(seen));`;
  const run = async env =>
    (
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, ...env },
        windowsHide: true,
        timeout: 20_000,
      })
    ).stdout
      .trimEnd()
      .split('\n');
  const [enabled, silent] = await Promise.all([run({ HOMEHUB_LOG: '1' }), run({ HOMEHUB_LOG: '' })]);
  assert.equal(silent.length, 1, 'nothing is printed outside Platform');
  const lines = enabled.filter(line => line.startsWith('homehub-log ')).map(line => parseActivityLine(line.slice(12)));
  const seen = JSON.parse(enabled.find(line => line.startsWith('seen ')).slice(5));
  assert.deepEqual(
    lines.map(({ level, action, code }) => [level, action, code]),
    [
      ['info', 'POST /api/devices/:id', 'http200'],
      ['warn', 'DELETE /refused', 'http403'],
      ['warn', 'POST /broken', 'aborted'],
    ],
  );
  assert.deepEqual(seen[0], [null, {}]);
  assert.deepEqual(seen[1], [request, { 'x-homehub-request': request }]);
  assert.equal(lines[0].request, request);
  assert.match(seen[2][0], /^[a-f0-9]{32}$/);
  assert.equal(lines[1].request, seen[2][0]);
});

test('the end of a process is a fault only when nobody asked for it', () => {
  const end = (exitCode, planned) => {
    const child = Object.assign(new EventEmitter(), { pid: 1, stdout: null, stderr: null });
    const entries = [];
    // Without a build ID nothing is kept in the process events of this computer.
    observeProcess(child, 'go2rtc', '', false, item => entries.push(item));
    if (planned) expectExit(child);
    child.emit('close', exitCode, exitCode === null ? 'SIGTERM' : null);
    return entries;
  };
  const exit = level => [{ level, action: 'process', code: 'exit' }];
  assert.deepEqual(end(0, false), exit('info'));
  assert.deepEqual(end(null, true), exit('info'));
  assert.deepEqual(end(null, false), exit('error'));
  assert.deepEqual(end(1, false), exit('error'));
});
