// Every HTTP route an application serves needs one explicit remote decision.
// The route lists are read from the application sources, so a new backend route
// fails this test until someone decides who may reach it through the gateway:
//   view    - any LAN account that was granted the application
//   control - only a control account
//   local   - never through the gateway: no page asks for it, only the services of the home computer
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { appPolicy, lanApps, lanPath, homeRulesPolicy, managementPolicy } from '../platform/gateway-policy.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path => readFile(join(root, path), 'utf8');

const cameraDevice = '/api/devices/{camera}/';
const dreameMap = '/api/v1/devices/{device}/maps/{id}/';
const internal = '/internal/dreame/';
const xiaomi = '/api/xiaomi/{flow}';

const routes = {
  camera: {
    view: [
      'GET /cameras/',
      'GET /cameras/recordings/',
      'GET /favicon.svg',
      'GET /health',
      'GET /assets/runtime.js',
      'GET /api/cameras',
      'GET /api/cameras/presentation',
      'GET /api/device-capabilities',
      'WS /stream',
      'GET ' + cameraDevice + 'session',
      'GET ' + cameraDevice + 'events',
      'GET ' + cameraDevice + 'event-image',
      'GET ' + cameraDevice + 'archive',
      'GET ' + cameraDevice + 'archive/{clip}',
      'POST ' + cameraDevice + 'archive/{clip}',
      'GET ' + cameraDevice + 'fast-videos',
      'GET ' + cameraDevice + 'fast-videos/{ticket}',
    ],
    control: ['step', 'angle', 'angles', 'control', 'quality', 'talk', 'power', 'settings', 'locate', 'catalog-warmup']
      .map(action => 'POST ' + cameraDevice + action)
      .concat(
        'GET ' + cameraDevice + 'power',
        'GET ' + cameraDevice + 'settings',
        'GET ' + cameraDevice + 'angles',
        'GET ' + cameraDevice + 'angles/{camera}',
        'POST ' + cameraDevice + 'fast-videos',
        'PATCH /api/cameras/{camera}/presentation',
        ['start', 'follow', 'stop', 'status', 'ticket', 'release'].map(
          action => 'POST /api/live-recordings/{camera}/' + action,
        ),
        'GET /api/live-recordings/download/{ticket}',
        'GET /api/cameras/{camera}/live-network',
        // Xiaomi account credentials and imports.
        'GET /api/xiaomi-account',
        'POST /api/xiaomi-account/signin',
        'POST /api/xiaomi-account/preview',
        'POST /api/xiaomi-account/import',
        'POST /api/xiaomi-account/refresh',
        'DELETE /api/xiaomi-account/saved/{secret}',
        'POST /api/xiaomi-account/saved/{secret}/refresh',
      ),
    local: [
      'GET /api/cameras/rule-targets',
      'GET /health/live',
      'GET /engine/video-rtc.js',
      // The gateway redirects these entry aliases itself.
      'GET /',
      'GET /cameras',
      'GET /cameras/recordings',
    ],
  },
  dreame: {
    view: [
      'GET /health',
      'GET /api/v1/session',
      'GET /api/v1/events',
      'GET /api/v1/maps/{id}',
      'GET /api/v1/maps/{id}/profiles',
      ...['view', 'shortcuts', 'exclusion-plans', 'exclusion-run', 'pass-presets'].map(
        name => 'GET ' + dreameMap + name,
      ),
      'GET /api/v1/devices/{device}/native-shortcuts',
      'GET /api/v1/devices/{device}/native-shortcuts/{id}',
      'GET /api/v1/devices/{device}/shortcut-aliases',
      'GET /api/v1/devices/{device}/cleaning-defaults',
      'GET /api/v1/history',
      'GET /api/v1/cleaning-totals',
      'GET /api/v1/history/{id}/map',
      'GET /api/v1/schedules',
      'GET /api/v1/obstacles',
      'GET /api/v1/obstacles/{id}/photo',
      'GET /api/v1/drive',
      'GET /api/v1/commands',
      'GET /api/v1/commands/{id}',
    ],
    control: [
      'POST /api/v1/login',
      'POST /api/v1/logout',
      'GET /api/v1/diagnostics',
      'GET /api/v1/diagnostics/camera',
      'GET /api/v1/diagnostics/hardware',
      'GET /api/v1/devices/{device}/voice',
      'POST /api/v1/devices/{device}/voice/official',
      'POST /api/v1/devices/{device}/voice/custom',
      'POST /api/v1/device',
      'POST /api/v1/default-device',
      'POST /api/v1/drive',
      'POST /api/v1/camera',
      'POST /api/v1/camera/talk/{id}',
      'GET /api/v1/camera/photos',
      'GET /api/v1/camera/photos/{id}',
      'GET /api/v1/camera/video/{id}',
      'POST /api/v1/commands',
      'POST /api/v1/commands/{id}',
      ...['view', 'shortcuts', 'exclusion-plans', 'exclusion-run', 'pass-presets'].map(
        name => 'POST ' + dreameMap + name,
      ),
      'POST /api/v1/devices/{device}/native-shortcuts',
      'POST /api/v1/devices/{device}/shortcut-aliases',
      'POST /api/v1/devices/{device}/cleaning-defaults',
      'POST /api/v1/devices/{device}/map-refresh',
      'POST /api/v1/devices/{device}/attention/{notice}/acknowledge',
    ],
    // An address that only refuses, a report for support, and the coordination and
    // replication endpoints between this computer's own services.
    local: [
      'POST /api/v1/schedules',
      'GET /api/v1/diagnostics/handoff-history',
      ...['replica', 'pass-presets'].flatMap(name =>
        ['GET', 'PUT'].map(method => method + ' ' + internal + name + '/{device}/{id}'),
      ),
      ...['run-arm', 'run-disarm', 'run-authority', 'run-lease'].map(name => 'POST ' + internal + name + '/{device}'),
      'GET ' + internal + 'run-stage/{device}/{id}',
      'POST ' + internal + 'run-stage/{device}/{id}',
      ...[
        'run-commit',
        'run-control',
        'run-classify',
        'run-cleanup',
        'run-reconcile-closed',
        'run-observe-stage',
        'run-backup-stop',
      ].map(name => 'POST ' + internal + name + '/{device}/{id}'),
      'GET ' + internal + 'run-readiness/{device}/{id}',
      'GET ' + internal + 'run-refusal/{device}',
      'GET ' + internal + 'run-manual/{device}',
      'POST ' + internal + 'run-manual/{device}',
      'GET ' + internal + 'run-manual-wait/{device}',
      'GET ' + internal + 'run-manual-completion/{device}',
      'POST ' + internal + 'run-manual-completion/{device}',
      'GET ' + internal + 'run-proof/{device}/{id}/{proof}',
      'GET ' + internal + 'run-identity/{device}/{id}',
      'POST ' + internal + 'run-projection/{device}',
      'POST ' + internal + 'run-stop/{device}/{id}/{run}/{stage}',
    ],
  },
  climate: {
    view: [
      'GET /',
      'GET /climate.webmanifest',
      'GET /climate-icon.png',
      'MOUNT /assets',
      'WS /api/events',
      'GET /api/health',
      'GET /api/overview',
      'GET /api/devices',
      'GET /api/devices/{id}',
      'GET /api/devices/{id}/capabilities',
      'GET /api/schedules',
      'GET /api/schedules/history',
      'GET /api/groups',
    ],
    control: [
      'PATCH /api/devices/{id}/state',
      'PATCH /api/devices/{id}/timer',
      'PUT /api/devices/{id}/auto-off',
      'PUT /api/timers',
      'POST /api/power',
      'POST /api/groups/{id}/execute',
      'POST /api/schedules',
      'PATCH /api/schedules/{id}',
      'POST /api/schedules/{id}/skip',
      'DELETE /api/schedules/{id}',
      'POST /api/schedule-batch',
      'PATCH /api/devices/{id}',
      'DELETE /api/devices/{id}',
      'POST /api/discovery',
      'POST /api/groups',
      'PATCH /api/groups/{id}',
      'DELETE /api/groups/{id}',
      'PUT /api/display',
      'GET /api/diagnostics',
      'GET /api/backup',
      'POST /api/backup',
    ],
    local: ['GET /home', 'HEAD /home', 'GET /health/homehub'],
  },
  lighting: {
    view: [
      'GET /',
      'GET /assets/{file}',
      'GET /lighting.webmanifest',
      'GET /lamp.svg',
      'WS /api/events',
      'GET /api/lighting/overview',
      'GET /api/lighting/devices',
      'GET /api/lighting/devices/{id}',
      'GET /api/lighting/devices/{id}/capabilities',
      'GET /api/lighting/devices/{id}/timer',
      'GET /api/lighting/profiles',
      'GET /api/lighting/schedules',
    ],
    control: [
      ...['state', 'main', 'ambient'].map(name => 'PATCH /api/lighting/devices/{id}/' + name),
      'POST /api/lighting/devices/{id}/timer',
      'POST /api/lighting/devices/{id}/flow',
      'POST /api/lighting/devices/{id}/step',
      'POST /api/lighting/profiles/{id}/apply',
      'POST /api/lighting/preview',
      'DELETE /api/lighting/preview/{token}',
      'POST /api/lighting/profiles',
      'POST /api/lighting/profiles/capture',
      'PATCH /api/lighting/profiles/{id}',
      'DELETE /api/lighting/profiles/{id}',
      'POST /api/lighting/schedules',
      'PATCH /api/lighting/schedules/{id}',
      'POST /api/lighting/schedules/{id}/skip',
      'DELETE /api/lighting/schedules/{id}',
      'POST /api/lighting/discovery',
      'PATCH /api/lighting/devices/{id}/name',
      'POST /api/lighting/devices/{id}/power-on-default',
      'GET /api/lighting/backup',
      'POST /api/lighting/backup',
    ],
    local: ['GET /home', 'HEAD /home', 'GET /health', 'GET /openapi.json'],
  },
  switcher: {
    view: [
      'MOUNT /',
      'GET /api/devices',
      'GET /api/events',
      'GET /api/summary',
      'GET /api/history',
      'GET /api/devices/{uid}/state',
      'GET /api/devices/{uid}/auto-shutdown',
      'GET /api/devices/{uid}/energy',
      'GET /api/devices/{uid}/schedules',
    ],
    control: [
      'POST /api/devices/{uid}/power',
      'PATCH /api/devices/{uid}/preferences',
      'PATCH /api/devices/{uid}/auto-shutdown',
      'POST /api/devices/{uid}/schedules',
      'PATCH /api/devices/{uid}/schedules/{slot}',
      'PUT /api/devices/{uid}/schedules/{slot}',
      'DELETE /api/devices/{uid}/schedules/{slot}',
      'PATCH /api/alerts/{event}',
      'GET /api/backup',
      'PUT /api/backup',
      'GET /api/diagnostics',
    ],
    local: ['GET /home', 'HEAD /home', 'GET /health', 'GET /api/schema'],
  },
  aircare: {
    view: [
      'GET /',
      'GET /assets/{file}',
      'GET /health',
      'GET /api/devices',
      'GET /api/devices/{aircare}/history',
      'GET /api/schedules',
    ],
    control: [
      'POST /api/devices/{aircare}/refresh',
      'POST /api/devices/{aircare}/command',
      'POST /api/schedules',
      'POST /api/devices',
      'PATCH /api/devices/{aircare}',
      'DELETE /api/devices/{aircare}',
      'GET /api/xiaomi',
      'POST /api/xiaomi',
      'POST /api/xiaomi/password',
      'GET ' + xiaomi + '/captcha/{challenge}',
      'POST ' + xiaomi + '/captcha',
      'POST ' + xiaomi + '/email/send',
      'POST ' + xiaomi + '/email/verify',
      'GET ' + xiaomi + '/qr',
      'DELETE ' + xiaomi,
      'POST ' + xiaomi + '/refresh',
      'POST ' + xiaomi + '/import',
    ],
    // The scheduler of this computer sends the planned command itself.
    local: ['GET /home', 'HEAD /home', 'POST /api/devices/{aircare}/scheduled-command'],
  },
};

const uuid = '11111111-2222-4333-8444-555555555555';
const samples = {
  camera: 'a'.repeat(24),
  aircare: '0123abcd',
  device: uuid,
  ticket: uuid,
  run: uuid,
  proof: uuid,
  notice: uuid,
  secret: 'b'.repeat(64),
  clip: '1700000000',
  id: '3',
  stage: '1',
  uid: 'ab12cd',
  flow: uuid,
  challenge: '1',
  token: 'token1',
  slot: '2',
  event: 'offline',
  file: 'app.js',
};
// A mounted directory stands for the files the pages request from it.
const mounted = { '/assets': ['/assets/app.js'], '/': ['/', '/dashboard.js', '/style.css'] };
const concrete = path =>
  path.replace(/\{(\w+)\}/g, (_, name) => {
    assert.ok(Object.hasOwn(samples, name), 'missing sample for {' + name + '}');
    return samples[name];
  });

test('every declared route gets exactly the gateway access that was decided for it', () => {
  assert.deepEqual(Object.keys(routes).sort(), [...lanApps].sort());
  for (const [app, decisions] of Object.entries(routes)) {
    const viewer = { apps: [app], role: 'view' };
    const operator = { apps: [app], role: 'control' };
    const listed = Object.values(decisions).flat();
    assert.equal(new Set(listed).size, listed.length, app + ' lists a route twice');
    for (const [decision, entries] of Object.entries(decisions)) {
      for (const entry of entries) {
        const [method, template] = entry.split(' ');
        const paths = method === 'MOUNT' ? mounted[template] : [concrete(template)];
        for (const path of paths) {
          const allowed = account =>
            Boolean(
              appPolicy(
                lanPath(app) + path,
                method === 'WS' || method === 'MOUNT' ? 'GET' : method,
                account,
                method === 'WS',
              ),
            );
          assert.equal(allowed(viewer), decision === 'view', app + ' view account: ' + entry);
          assert.equal(allowed(operator), decision !== 'local', app + ' control account: ' + entry);
        }
      }
    }
    for (const path of ['/api/undeclared', '/internal/undeclared', '/docs', '/redoc', '/openapi.json']) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal(appPolicy(lanPath(app) + path, method, operator), null, app + ' ' + method + ' ' + path);
      }
    }
  }
});

const hubRoutes = {
  // An account that controls every application, and nobody else.
  manage: [
    'GET /manage/',
    'GET /api/v1/system/status',
    'GET /api/v1/system/cluster/configuration',
    'GET /api/v1/system/events',
    'GET /api/v1/system/problems',
    'POST /api/v1/system/problems/seen/12',
    'GET /api/v1/system/support',
    'GET /api/v1/system/backups',
    'POST /api/v1/system/backups',
    'GET /api/v1/system/devices',
    'POST /api/v1/system/devices/{job}/remove',
    'GET /api/v1/system/operations',
    'GET /api/v1/system/operations/{job}',
    ...['start', 'stop', 'restart', 'rollback'].map(action => 'POST /api/v1/system/apps/camera/' + action),
    'POST /api/v1/system/backups/{job}/camera/restore',
  ],
  // The gateway has a home page, addresses and shortcuts of its own.
  local: ['GET /', 'GET /health', 'GET /api/v1/system/apps', 'GET /cameras', 'GET /api/v1/shortcuts/camera'],
};

test('the schedules and rules of the home follow the applications and the role of an account', () => {
  const all = { apps: lanApps, role: 'control' };
  const watching = { apps: lanApps, role: 'view' };
  const one = { apps: ['climate'], role: 'control' };
  const rule = '/api/v1/home-rules/aaaaaaaa-1111-4111-8111-111111111111';
  const expected = [
    ['GET /api/v1/home-rules/climate/schedules', [all, watching, one]],
    ['GET /api/v1/home-rules/climate/devices', [all, watching, one]],
    ['POST /api/v1/home-rules/climate/schedules', [all, one]],
    ['GET /api/v1/home-rules/aircare/schedules', [all, watching]],
    ['GET /api/v1/home-rules/camera/settings/' + 'a'.repeat(24), [all]],
    // A rule may move every device of the home.
    ['GET /api/v1/home-rules', [all]],
    ['GET /api/v1/home-rules/runs', [all]],
    ['POST ' + rule, [all]],
    ['POST ' + rule + '/run', [all]],
    // Only the supervisor of this computer sends single steps.
    ['POST /api/v1/home-rules/step', []],
    ['DELETE ' + rule, []],
    ['GET /api/v1/home-rules/other/schedules', []],
  ];
  for (const [entry, accounts] of expected) {
    const [method, path] = entry.split(' ');
    for (const account of [all, watching, one])
      assert.equal(Boolean(homeRulesPolicy(path, method, account)), accounts.includes(account), entry + account.role);
  }
});

test('the Hub serves only its management page through the gateway, to an account that controls everything', async () => {
  const owner = { apps: lanApps, role: 'control' };
  const others = [
    { apps: lanApps, role: 'view' },
    { apps: lanApps.slice(1), role: 'control' },
    { apps: [], role: 'control' },
  ];
  for (const [decision, entries] of Object.entries(hubRoutes))
    for (const entry of entries) {
      const [method, template] = entry.split(' ');
      const path = template.replace('{job}', 'a'.repeat(32));
      assert.equal(Boolean(managementPolicy(path, method, owner)), decision === 'manage', entry);
      for (const account of others) assert.equal(managementPolicy(path, method, account), null, entry);
      for (const other of ['PUT', 'PATCH', 'DELETE']) assert.equal(managementPolicy(path, other, owner), null, entry);
    }
  // A new fixed address of the Hub needs a decision here.
  const listed = new Set(Object.values(hubRoutes).flatMap(entries => entries.map(entry => entry.split(' ')[1])));
  const server = await source('hub/server.mts');
  const fixed = [...server.matchAll(/\bpath === '(\/(?:api|health)[^']*)'/g)].map(match => match[1]);
  assert.ok(fixed.length >= 8, 'the Hub routes changed shape');
  for (const path of fixed) assert.ok(listed.has(path), 'undecided Hub path ' + path);
});

const declared = app => Object.values(routes[app]).flat().sort();

async function sourceFiles(directory, extension) {
  const found = [];
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const path = directory + '/' + entry.name;
    if (entry.isDirectory()) {
      if (!/^(?:tests|node_modules|\.venv.*|venv|__pycache__|\.web|web|dist|target)$/.test(entry.name)) {
        found.push(...(await sourceFiles(path, extension)));
      }
    } else if (entry.name.endsWith(extension) && !entry.name.startsWith('test_') && entry.name !== 'tests.rs')
      found.push(path);
  }
  return found;
}

// The text between a call's parentheses, skipping quoted strings.
function callBody(text, open) {
  for (let depth = 0, index = open; index < text.length; index++) {
    const character = text[index];
    if (character === '"' || character === "'") {
      for (index++; index < text.length && text[index] !== character; index++) if (text[index] === '\\') index++;
    } else if (character === '(') depth++;
    else if (character === ')' && --depth === 0) return text.slice(open + 1, index);
  }
  throw new Error('unbalanced route declaration');
}

function pythonRoutes(text, file) {
  const found = [];
  for (const match of text.matchAll(
    /@\w+\.(get|post|put|patch|delete|websocket)\(|\.(add_api_route|api_route|mount|add_route|add_websocket_route|add_api_websocket_route|include_router)\(/g,
  )) {
    const [whole, verb, registration] = match;
    const body = callBody(text, match.index + whole.length - 1);
    const path = /^\s*(?:(api|API)\s*\+\s*)?"(\/[^"]*)"/.exec(body);
    assert.ok(path, file + ' declares a route this test cannot read: ' + whole + body.slice(0, 60));
    if (path[1]) assert.match(file, /^apps\/lighting\//, 'only Lighting uses an API prefix');
    const template = (path[1] ? '/api/lighting' : '') + path[2];
    const name = { '{identity}': '{aircare}', '{flow_id}': '{flow}', '{name}': '{file}' };
    const normal = file.startsWith('apps/aircare/')
      ? template.replace(/\{(?:identity|flow_id|name)\}/g, key => name[key])
      : template.replace('{name}', '{file}');
    if (verb) found.push((verb === 'websocket' ? 'WS' : verb.toUpperCase()) + ' ' + normal);
    else if (registration === 'mount') found.push('MOUNT ' + normal);
    else {
      const methods = /methods\s*=\s*\[([^\]]+)\]/.exec(body);
      assert.ok(
        methods && (registration === 'add_api_route' || registration === 'api_route'),
        file + ' uses an unsupported route registration: ' + registration,
      );
      for (const method of methods[1].match(/[A-Z]+/g)) found.push(method + ' ' + normal);
    }
  }
  return found;
}

test('the Python applications declare only routes with a remote decision', async () => {
  for (const app of ['climate', 'lighting', 'switcher', 'aircare']) {
    const found = [];
    for (const file of await sourceFiles('apps/' + app, '.py')) found.push(...pythonRoutes(await source(file), file));
    assert.deepEqual([...new Set(found)].sort(), declared(app), app);
  }
});

function rustRoutes(text, file) {
  // Test modules start their own local fixtures; they are not served routes.
  const code = text.split(/#\[cfg\(test\)\]\s*(?:pub(?:\(crate\))?\s+)?mod\s+\w+\s*\{/)[0];
  // voice.rs opens a short-lived listener on a private address so the robot can
  // download one uploaded file. It is a separate socket, not part of the service.
  if (file.endsWith('/voice.rs')) {
    // Compare without whitespace: rustfmt decides where the call wraps.
    assert.deepEqual(
      code.match(/\bRouter::new\(\)\s*\.route\(\s*[^,\s]+/g)?.map(call => call.replace(/\s+/g, '')),
      ['Router::new().route(&path'],
    );
    assert.equal(code.match(/\bRouter::new\b/g).length, 1);
    return [];
  }
  // All served routers are built in main.rs; composing one elsewhere would hide routes.
  if (file.endsWith('/main.rs'))
    assert.doesNotMatch(code, /\.(?:nest|merge|route_service|nest_service)\(/, file + ' composes routers');
  else assert.doesNotMatch(code, /\bRouter::new\b/, file + ' builds a router');
  const found = [];
  for (const match of code.matchAll(/\.route\(/g)) {
    const body = callBody(code, match.index + match[0].length - 1);
    if (!body.trim()) continue; // a getter named route(), not a router registration
    const path = /^\s*"(\/[^"]*)"\s*,/.exec(body);
    assert.ok(path, file + ' declares a route this test cannot read: ' + body.slice(0, 60));
    // Walk the method router: get(..).post(..).layer(..)
    let rest = body.slice(path[0].length);
    for (let step; (step = /^\s*\.?\s*(\w+)\(/.exec(rest));) {
      const inner = callBody(rest, step[0].length - 1);
      if (step[1] !== 'layer') {
        assert.match(step[1], /^(?:get|post|put|patch|delete)$/, file + ' ' + path[1]);
        found.push(step[1].toUpperCase() + ' ' + path[1]);
      }
      rest = rest.slice(step[0].length + inner.length + 1);
    }
    assert.match(rest, /^\s*,?\s*$/, file + ' has a method router this test cannot read: ' + path[1]);
  }
  return found;
}

test('the Dreame engine declares only routes with a remote decision', async () => {
  const found = [];
  for (const file of await sourceFiles('apps/dreame/services/dreame-engine/src', '.rs')) {
    found.push(...rustRoutes(await source(file), file));
  }
  const normal = found.map(entry =>
    entry
      .replace('{run}/{proof}', '{id}/{proof}')
      .replace(/run-identity\/\{device\}\/\{run\}/, 'run-identity/{device}/{id}'),
  );
  assert.deepEqual([...new Set(normal)].sort(), declared('dreame'));
});

// The camera service matches paths itself. Each matcher it contains has to be
// known here, so adding an action or a path fails until it gets a decision.
test('the camera service matches only paths with a remote decision', async () => {
  const paths = new Set(declared('camera').map(entry => entry.split(' ')[1]));
  const service =
    (await source('apps/camera/device-routes.mts')) + (await source('apps/camera/device-recording-routes.mts'));
  const actions = /devices\\\/\(\[a-f0-9\]\{24\}\)\\\/\(([a-z|-]+)\)/.exec(service);
  const recording =
    /live-recordings\\\/\(\?:download\\\/\(\[a-f0-9-\]\{36\}\)\|\(\[a-f0-9\]\{24\}\)\\\/\(([a-z|-]+)\)\)/.exec(service);
  assert.ok(actions && recording, 'camera device matchers changed shape');
  const listed = prefix =>
    [
      ...new Set(
        [...paths].filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length).split('/')[0]),
      ),
    ].sort();
  // The fast videos and the saved angles have a module and a matcher of their own, compared below.
  assert.deepEqual([...actions[1].split('|'), 'angles', 'fast-videos'].sort(), listed(cameraDevice));
  assert.deepEqual(recording[1].split('|').sort(), listed('/api/live-recordings/{camera}/'));

  // The device routes were compared above; every other module of the service is read here.
  const modules = (await readdir(join(root, 'apps/camera'))).filter(
    name => name.endsWith('.mts') && !['device-routes.mts', 'device-recording-routes.mts'].includes(name),
  );
  const server = (await Promise.all(modules.map(name => source('apps/camera/' + name)))).join('\n');
  const fixed = [...server.matchAll(/(?:\bpath(?:name)? === |\bcase )'(\/[^']*)'/g)].map(match => match[1]);
  assert.ok(fixed.length >= 8, 'the camera routes changed shape');
  for (const path of fixed) assert.ok(paths.has(path), 'undecided camera path ' + path);
  const expressions = [...server.matchAll(/\/(\^\\\/(?:api|engine)[^\n]*?\$)\/(?=\.|;|\))/g)]
    .map(match => match[1])
    .sort();
  assert.deepEqual(
    expressions,
    [
      String.raw`^\/api\/cameras\/([0-9a-f]{24})\/live-network$`,
      String.raw`^\/api\/cameras\/([0-9a-f]{24})\/presentation$`,
      String.raw`^\/api\/devices\/([a-f0-9]{24})\/angles(?:\/([a-f0-9]{24}))?$`,
      String.raw`^\/api\/devices\/([a-f0-9]{24})\/fast-videos(?:\/([a-f0-9-]{36}))?$`,
      String.raw`^\/api\/xiaomi-account(?:\/(?:preview|import|refresh|saved\/[a-f0-9]{64}(?:\/refresh)?))?$`,
    ],
    'camera server matchers changed: give each new path a remote decision',
  );
});
