import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as tcpServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { ControlPlane, isUuid, projectOrigin } from '../../platform/cluster/control-plane.mts';
import { definitionMutation, definitionReceipt } from '../../platform/cluster/definition-contract.mts';
import { initialImport, initialImportReceipt } from '../../platform/cluster/initial-import.mts';
import { NodeAuth } from '../../platform/cluster/node-auth.mts';
import { manageOwner } from '../../platform/cluster/owner.mts';
import { dispatchLightingPower } from './lighting-dispatch-fixture.mts';

function data(operation, response) {
  if (response.error || !response.data) throw new Error(`${operation} failed (${response.error?.status ?? 'no data'})`);
  return response.data;
}

function fixtureTotp(secret) {
  // The disposable authenticator uses the default six-digit SHA-1, 30-second TOTP settings.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const codes = [...secret.replace(/=+$/, '').toUpperCase()].map(char => alphabet.indexOf(char));
  if (!codes.length || codes.some(code => code < 0)) throw new Error('Invalid fixture TOTP key');
  const bits = codes.map(code => code.toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(octet => Number.parseInt(octet, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  key.fill(0);
  const offset = digest.readUInt8(digest.length - 1) & 0xf;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

async function wireFixture(unit, installations, schedule, connection, options = {}) {
  const messages = [];
  const errors = [];
  const sockets = new Set();
  const lamp = tcpServer(async socket => {
    sockets.add(socket);
    socket.on('error', error => errors.push(error));
    socket.on('close', () => sockets.delete(socket));
    try {
      for await (const line of createInterface({ input: socket, crlfDelay: Infinity })) {
        const message = JSON.parse(line);
        assert.ok(Number.isSafeInteger(message.id));
        messages.push(message.method);
        let answer;
        if (message.method === 'set_power') {
          assert.deepEqual(message.params, ['on', 'sudden', 0]);
          unit.power = true;
          unit.writes++;
          if (options.dropConnection) {
            socket.end();
            break;
          }
          answer = options.rejectAck ? { error: { code: -1, message: 'Fixture ACK loss' } } : { result: ['ok'] };
        } else {
          assert.equal(message.method, 'get_prop');
          answer = {
            result: message.params.map(name =>
              ['main_power', 'power'].includes(name) ? (unit.power ? 'on' : 'off') : '',
            ),
          };
        }
        socket.write(JSON.stringify({ id: message.id, ...answer }) + '\r\n');
      }
    } catch (error) {
      errors.push(error);
      socket.destroy();
    }
  });
  await new Promise(resolve => lamp.listen(0, '127.0.0.1', resolve));
  async function execute({ token, proof }, stopAt = undefined) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.env.HOMEHUB_TEST_PYTHON || 'python',
        [fileURLToPath(new URL('./lighting-wire-fixture.py', import.meta.url))],
        { stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(15000) },
      );
      const output = [];
      let interrupted = false;
      child.stdin.on('error', reject);
      child.on('error', reject);
      child.stdout.on('data', chunk => {
        output.push(chunk);
        if (stopAt && !interrupted && Buffer.concat(output).toString().trim() === 'paused') interrupted = child.kill();
      });
      child.on('close', code => {
        if (interrupted) resolve('interrupted');
        else if (code === 0 && !stopAt) resolve(Buffer.concat(output).toString().trim());
        else reject(new Error('Lighting wire fixture failed'));
      });
      child.stdin.end(
        JSON.stringify({
          ...connection,
          token,
          node: proof.nodeId,
          vendorRef: unit.vendor,
          device: unit.id,
          lampPort: lamp.address().port,
          stopAt,
          plan: candidate(unit),
        }),
      );
    });
  }
  try {
    schedule([unit], options.elapsedMs);
    let contenders = installations;
    let expected = options.dropConnection ? 'uncertain' : 'verified';
    if (options.interruption) {
      assert.equal(await execute(installations[0], options.interruption), 'interrupted');
      assert.equal(unit.writes, options.interruption === 'finish' ? 1 : 0);
      contenders = installations.slice(1);
      if (options.interruption === 'claim') await delay(3200);
      else expected = 'notClaimed';
    }
    const results = await Promise.all(contenders.map(installation => execute(installation)));
    if (options.preferFirst) assert.equal(results[0], 'verified');
    const writes = options.interruption === 'begin' ? 0 : 1;
    assert.equal(unit.writes, writes);
    assert.equal(messages.filter(method => method === 'set_power').length, writes);
    assert.equal(unit.power, writes === 1);
    assert.deepEqual(results.sort(), [...contenders.slice(1).map(() => 'notClaimed'), expected]);
    assert.equal(await execute(installations[0]), 'notClaimed');
    assert.equal(unit.writes, writes);
    if (options.interruption === 'begin' || options.interruption === 'finish') {
      await delay(12500);
      const { node, proof } = installations[1];
      assert.equal(await node.lightingPowerReadiness(proof.nodeId, unit.id, unit.revision), 'uncertain');
      assert.equal(await execute(installations[1]), 'notClaimed');
      assert.equal(unit.writes, writes);
    }
    assert.deepEqual(errors, []);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => lamp.close(resolve));
  }
}

function candidate(unit) {
  return { occurrenceUtc: unit.due, deviceRevision: unit.revision, definitionRevision: 1, power: true };
}

async function lightingFixture(home, database, manager, installations, t, connection) {
  const units = Array.from({ length: 112 }, (_, index) => ({
    id: randomUUID(),
    schedule: randomUUID(),
    vendor: '0x' + (index + 1).toString(16),
    revision: index + 2,
    power: false,
    writes: 0,
  }));
  const targets = new Map(units.map(unit => [unit.id, unit]));
  const errors = [];
  const lamp = createServer(async (request, response) => {
    try {
      const unit = targets.get(request.url?.slice(1));
      assert.ok(unit);
      if (request.method === 'POST') {
        const buffers = [];
        for await (const chunk of request) buffers.push(chunk);
        const setting = JSON.parse(Buffer.concat(buffers));
        assert.equal(typeof setting.power, 'boolean');
        unit.power = setting.power;
        unit.writes++;
      } else assert.equal(request.method, 'GET');
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ power: unit.power, vendorRef: unit.vendor }));
    } catch (error) {
      errors.push(error);
      response.writeHead(500).end();
    }
  });
  await new Promise(resolve => lamp.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise(resolve => {
        lamp.closeAllConnections();
        lamp.close(resolve);
      }),
  );
  const fixture = 'http://127.0.0.1:' + lamp.address().port;
  const seed = sql =>
    execFileSync('psql', [database.href, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], { stdio: 'pipe', input: sql });
  const peers = installations.map(({ proof }) => proof.nodeId);
  seed(`
    insert into homehub_private.catalog_devices(home_id,id,revision,adapter,vendor_ref,label,room)
      values ${units.map(unit => `('${home}','${unit.id}',${unit.revision},'lighting','${unit.vendor}','Fixture','')`).join(',')};
    insert into homehub_private.definition_streams(home_id,adapter,revision) values ('${home}','lighting',1);
    insert into homehub_private.lighting_power_bindings(home_id,device_id,node_id,catalog_revision)
    select d.home_id,d.id,n.node_id,d.revision from homehub_private.catalog_devices d
      cross join (values ${peers.map(id => `('${id}'::uuid)`).join(',')}) n(node_id)
      where d.home_id='${home}' and d.adapter='lighting' and d.id<>'${units[0].id}';
  `);
  const first = installations[0];
  assert.equal(
    await first.node.lightingPowerClaim(first.proof.nodeId, units[0].id, {
      ...candidate(units[0]),
      occurrenceUtc: new Date().toISOString(),
    }),
    null,
  );
  await assert.rejects(first.node.lightingPowerBinding(first.proof.nodeId, units[0].id, 2), /403/);
  for (const id of peers) await manager.lightingPowerBinding(id, units[0].id, 2);
  async function run(unit, { proof, node }) {
    const url = fixture + '/' + unit.id;
    const { vendorRef } = await fetch(url).then(result => result.json());
    return dispatchLightingPower(
      node,
      proof.nodeId,
      unit.id,
      {
        vendorRef,
        async setPower(power, consumeGuard) {
          if (!consumeGuard()) return null;
          assert.equal(consumeGuard(), false);
          const response = await fetch(url, { method: 'POST', body: JSON.stringify({ power }) });
          return (await response.json()).power;
        },
      },
      candidate(unit),
    );
  }
  function schedule(batch, elapsedMs = 0) {
    const due = new Date(Date.now() - elapsedMs).toISOString();
    for (const unit of batch) unit.due = due;
    seed(`
      insert into homehub_private.definition_records(home_id,adapter,id,kind,revision,document)
      select '${home}','lighting',seed_row.schedule,'schedule',1,
       jsonb_build_object('name','Fixture','devices',jsonb_build_array(seed_row.device),'cadence','once',
         'days','[]'::jsonb,'time',null,'end',null,'at','${due}',
         'profile',null,'action','{"main_power":true}'::jsonb,'enabled',true,'pausedUntil',null,'skipUtc',null)
      from (values ${batch.map(unit => `('${unit.schedule}'::uuid,'${unit.id}'::uuid)`).join(',')}) seed_row(schedule,device);
    `);
  }
  for (let offset = 0; offset < 100; offset += 10) {
    const batch = units.slice(offset, offset + 10);
    schedule(batch);
    if (offset === 0) {
      const unit = batch[0];
      for (const change of [
        { deviceRevision: unit.revision + 1 },
        { definitionRevision: 2 },
        { power: false },
        { occurrenceUtc: unit.due.replace(/Z$/, '001Z') },
      ])
        assert.equal(
          await first.node.lightingPowerClaim(first.proof.nodeId, unit.id, { ...candidate(unit), ...change }),
          null,
        );
    }
    await Promise.all(
      batch.map(async unit => {
        const results = await Promise.all(installations.map(installation => run(unit, installation)));
        assert.deepEqual(results.sort(), ['notClaimed', 'notClaimed', 'verified']);
        assert.equal(unit.writes, 1);
        assert.equal(unit.power, true);
      }),
    );
  }
  for (const unit of units.slice(90, 100)) assert.equal(await run(unit, first), 'notClaimed');
  assert.equal(
    units.slice(0, 100).reduce((count, unit) => count + unit.writes, 0),
    100,
  );
  assert.deepEqual(errors, []);
  for (let index = 0; index < installations.length; index++) {
    await wireFixture(units[100 + index], [installations[index]], schedule, connection);
  }
  await wireFixture(units[103], installations, schedule, connection);
  await wireFixture(units[104], installations, schedule, connection, { rejectAck: true });
  await wireFixture(units[105], installations, schedule, connection, { dropConnection: true });
  t.diagnostic(
    'The Python executor sent one Yeelight wire write in each of six independent schedules, including lost acknowledgments.',
  );
  await Promise.all(
    ['claim', 'begin', 'finish'].map((interruption, index) =>
      wireFixture(units[106 + index], installations, schedule, connection, { interruption }),
    ),
  );
  t.diagnostic(
    'A lost executor was replaced after a claim expired. Interruptions after begin and after wire did not cause another write.',
  );

  assert.deepEqual(await manager.lightingExecutorOrder(null), []);
  await assert.rejects(first.node.lightingExecutorOrder(peers), /403/);
  await assert.rejects(manager.lightingExecutorOrder([peers[0], peers[0]]), /400/);
  await assert.rejects(manager.lightingExecutorOrder([randomUUID()]), /400/);
  assert.deepEqual(await manager.lightingExecutorOrder(peers), peers);
  assert.deepEqual(await manager.lightingExecutorOrder(null), peers);
  const orderedLamp = units[109];
  assert.equal(
    await first.node.lightingPowerReadiness(first.proof.nodeId, orderedLamp.id, orderedLamp.revision, true),
    'ready',
  );
  await wireFixture(orderedLamp, installations, schedule, connection, { preferFirst: true });
  await wireFixture(units[110], [installations[2]], schedule, connection);
  const handoverLamp = units[111];
  for (const { node, proof } of installations.slice(0, 2)) {
    assert.equal(
      await node.lightingPowerReadiness(proof.nodeId, handoverLamp.id, handoverLamp.revision, true),
      'ready',
    );
  }
  await wireFixture(handoverLamp, [installations[2]], schedule, connection, { elapsedMs: 4700 });
  assert.deepEqual(await manager.lightingExecutorOrder([]), []);
  t.diagnostic(
    'The preferred verified installation won, and another installed identity dispatched alone with or without recent readiness from missing peers.',
  );
}

test(
  'Supabase Auth signs tokens for one MFA owner and three isolated nodes through the real Data API',
  { timeout: 110000 },
  async t => {
    const connectionFile = resolve(process.env.HOMEHUB_AUTH_TEST_CONNECTION ?? '');
    const connection = parseEnv(readFileSync(connectionFile, 'utf8'));
    const origin = projectOrigin(connection.API_URL);
    const db = new URL(connection.DB_URL);
    if (
      !origin.startsWith('http://127.0.0.1:') ||
      db.hostname !== '127.0.0.1' ||
      db.protocol !== 'postgresql:' ||
      db.username !== 'postgres' ||
      db.pathname !== '/postgres' ||
      !connection.SERVICE_ROLE_KEY ||
      !connection.ANON_KEY
    ) {
      throw new Error('The Auth integration test requires a disposable loopback Supabase stack');
    }
    const { createClient } = createRequire(join(dirname(connectionFile), 'package.json'))('@supabase/supabase-js');
    const client = (key = connection.ANON_KEY) =>
      createClient(origin, key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
    const admin = client(connection.SERVICE_ROLE_KEY);
    const password = randomBytes(24).toString('hex');
    const makeUser = async () => {
      const email = `homehub-${randomUUID()}@example.com`;
      const { user } = data(
        'Create fixture user',
        await admin.auth.admin.createUser({ email, password, email_confirm: true }),
      );
      assert.equal(isUuid(user.id), true);
      const auth = client().auth;
      const { session } = data('Sign in fixture user', await auth.signInWithPassword({ email, password }));
      return { userId: user.id, email, token: session.access_token };
    };

    const signUp = await client().auth.signUp({ email: `blocked-${randomUUID()}@example.com`, password });
    assert.equal(signUp.error?.code, 'signup_disabled');
    const [owner, ...installations] = await Promise.all(Array.from({ length: 4 }, () => makeUser()));
    const home = randomUUID();
    const otherHome = randomUUID();
    const actors = [owner, ...installations].map(
      ({ userId }, index) => `('${home}','${userId}','${index ? 'node' : 'owner'}')`,
    );
    try {
      execFileSync('psql', [db.href, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], {
        stdio: 'pipe',
        input: `
      INSERT INTO homehub_private.homes(id) VALUES ('${home}'),('${otherHome}');
      INSERT INTO homehub_private.principals(home_id,user_id,role) VALUES ${actors.join(',')};
    `,
      });
    } catch {
      throw new Error('Could not seed disposable Auth fixture memberships');
    }

    const key = connection.PUBLISHABLE_KEY || connection.ANON_KEY;
    const api = (accessToken, target = home) =>
      new ControlPlane({ origin, home: target, publishableKey: key, accessToken });
    await assert.rejects(api(owner.token).listNodes(), /403/);
    const args = [origin, key, owner.email, owner.userId];
    await assert.rejects(
      manageOwner(['enroll-mfa', ...args.slice(0, 3), installations[0].userId], [password]),
      /does not match/,
    );
    const abandoned = await manageOwner(['enroll-mfa', ...args], [password]);
    assert.equal(abandoned.state, 'enrollmentStarted');
    assert.deepEqual(await manageOwner(['enroll-mfa', ...args], [password]), {
      state: 'pending',
      factorId: abandoned.factorId,
    });
    assert.deepEqual(await manageOwner(['cancel-mfa', ...args, abandoned.factorId], [password]), {
      state: 'canceled',
      factorId: abandoned.factorId,
    });
    const factor = await manageOwner(['enroll-mfa', ...args], [password]);
    assert.equal(factor.state, 'enrollmentStarted');
    assert.notEqual(factor.factorId, abandoned.factorId);
    assert.deepEqual(
      await manageOwner(['verify-mfa', ...args, factor.factorId], [password, fixtureTotp(factor.setupKey)]),
      { state: 'verified', factorId: factor.factorId },
    );
    await assert.rejects(manageOwner(['cancel-mfa', ...args, factor.factorId], [password]), /active MFA factor/);
    const auth = new NodeAuth(origin, key);
    const signedIn = await auth.signIn(owner.email, password);
    // Auth prevents reusing an OTP after successful verification. Wait for the next code.
    await new Promise(resolve => setTimeout(resolve, 30500 - (Date.now() % 30000)));
    const manager = api(await auth.verifyOwner(signedIn, fixtureTotp(factor.setupKey)));
    assert.deepEqual(await manager.listNodes(), []);

    const enrolled = await Promise.all(
      installations.map(async ({ token }) => {
        const node = api(token);
        const proof = { nodeId: randomUUID(), publicKey: randomBytes(32).toString('hex'), code: randomUUID() };
        await node.pair(proof);
        assert.deepEqual(await node.readShadow(proof.nodeId, null), { state: 'pending' });
        await assert.rejects(node.readDefinitions('climate', null), /403/);
        await assert.rejects(node.contact(proof.nodeId), /403/);
        return { node, token, proof };
      }),
    );
    for (const { node, proof } of enrolled) {
      await manager.approve(proof);
      assert.equal((await node.contact(proof.nodeId)).nodeId, proof.nodeId);
    }
    assert.equal((await manager.listNodes()).length, 3);
    const id = randomUUID();
    const config = initialImport(
      {
        format: 1,
        origin,
        home,
        importId: randomUUID(),
        devices: [{ id, value: { adapter: 'climate', vendorRef: '112233445566', name: 'Fixture AC', room: '' } }],
        climate: [
          { id: randomUUID(), kind: 'group', value: { name: 'Example group', actions: { [id]: { power: 1 } } } },
        ],
        lighting: [],
      },
      { origin, home },
    );
    await assert.rejects(api(owner.token).publishInitialImport(config), /403/);
    await assert.rejects(enrolled[0].node.publishInitialImport(config), /403/);
    assert.deepEqual(initialImportReceipt(await manager.publishInitialImport(config)), {
      catalog: 1,
      climate: 1,
      lighting: 0,
    });
    assert.deepEqual(initialImportReceipt(await manager.publishInitialImport(config)), {
      catalog: 1,
      climate: 1,
      lighting: 0,
    });
    const snapshots = await Promise.all(enrolled.map(({ node }) => node.readDefinitions('climate', null)));
    assert.equal(snapshots[0].items.length, 1);
    assert.deepEqual(snapshots[1], snapshots[0]);
    assert.deepEqual(snapshots[2], snapshots[0]);
    const [first, second] = enrolled;
    const shadow = await first.node.readShadow(first.proof.nodeId, null);
    assert.deepEqual(shadow.revisions, { catalog: 1, climate: 1, lighting: 0 });
    assert.deepEqual(shadow.snapshot.climate, snapshots[0]);
    assert.equal((await first.node.readShadow(first.proof.nodeId, shadow.revisions)).snapshot, null);
    await assert.rejects(second.node.contact(first.proof.nodeId), /403/);
    await assert.rejects(api(first.token, otherHome).readDefinitions('climate', null), /403/);
    const schedule = randomUUID();
    const scheduleValue = {
      name: 'Cloud edit fixture',
      cadence: 'once',
      at: new Date(Date.now() + 3600000).toISOString(),
      enabled: true,
      days: [],
      time: null,
      end: null,
      devices: [id],
      profile: null,
      action: { power: 1 },
      skipUtc: null,
      pausedUntil: null,
    };
    const change = (revision, value) =>
      definitionMutation({
        adapter: 'climate',
        expectedRevision: revision,
        mutationId: randomUUID(),
        changes: [{ id: schedule, kind: 'schedule', value }],
      });
    const creation = change(1, scheduleValue);
    await assert.rejects(first.node.mutateDefinitions(creation), /403/);
    assert.deepEqual(definitionReceipt(await manager.mutateDefinitions(creation)), { status: 'applied', cursor: 2 });
    assert.deepEqual(definitionReceipt(await manager.mutateDefinitions(creation)), { status: 'applied', cursor: 2 });
    assert.deepEqual(
      definitionReceipt(await manager.mutateDefinitions(change(1, { ...scheduleValue, enabled: false }))),
      { status: 'conflict', cursor: 2 },
    );
    assert.deepEqual(
      definitionReceipt(await manager.mutateDefinitions(change(2, { ...scheduleValue, enabled: false }))),
      { status: 'applied', cursor: 3 },
    );
    const caughtUp = await Promise.all(
      enrolled.map(({ node, proof }) => node.readShadow(proof.nodeId, shadow.revisions)),
    );
    for (const current of caughtUp) {
      assert.equal(current.revisions.climate, 3);
      assert.equal(current.snapshot.climate.items.find(record => record.id === schedule).value.enabled, false);
      assert.deepEqual(current, caughtUp[0]);
    }
    await lightingFixture(home, db, manager, enrolled, t, { origin, home, key });
    await manager.revoke(first.proof.nodeId);
    await assert.rejects(first.node.readDefinitions('climate', 1), /403/);
    await assert.rejects(first.node.readShadow(first.proof.nodeId, null), /403/);
    assert.equal((await second.node.readDefinitions('climate', 3)).cursor, 3);
  },
);
