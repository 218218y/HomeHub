import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';
import { requireGatewayPolicies, appPolicy } from '../platform/gateway-policy.mts';
import { componentPort, componentSpec, runtimeRegistry } from '../platform/runtime-contract.mts';
import { isBackupManifest } from '../platform/backup-contract.mts';
import { buildSuites } from '../platform/build-evidence.mts';

const root = new URL('../', import.meta.url);
const load = async file => await readFile(new URL(file, root), 'utf8');

test('the registry covers Gateway policies, build assets and the CI matrix', async () => {
  const registry = runtimeRegistry(JSON.parse(await load('config/apps.json')), {});
  requireGatewayPolicies(registry.apps);
  const workflow = await load('.github/workflows/windows-quality.yml');
  const matrix = /^\s+component: \[([^\]\r\n]*)\]/m
    .exec(workflow)?.[1]
    ?.split(',')
    .map(id => id.trim());
  const python = Object.entries(registry.apps).filter(([, spec]) => spec.adapter === 'python');
  assert.deepEqual(
    matrix,
    python.map(([id]) => id),
  );
  const icons = await load('shared/ui/icons.svg');
  for (const [id, spec] of Object.entries(registry.apps)) {
    assert.ok(buildSuites(id).length);
    if (spec.home) assert.ok(icons.includes('id="' + spec.home.icon + '"'), `Missing Hub icon for ${id}`);
    if (spec.adapter === 'python') {
      assert.ok(spec.build, `Missing Python build registration for ${id}`);
      await access(new URL('apps/' + id + '/' + spec.build.script, root));
    }
  }
});

test('a synthetic local component uses registered identity, schema and ports without gaining LAN access', async () => {
  const defaults = JSON.parse(await load('config/apps.json'));
  const id = 'fixture-device';
  const spec = {
    label: 'Fixture device',
    adapter: 'python',
    entry: 'Fixture.exe',
    page: '/',
    health: '/health/homehub',
    service: 'fixture-device',
    dataSchema: 1,
    database: 'fixture.sqlite3',
    gateway: false,
    build: { script: 'Build.ps1', versionModule: 'main' },
    home: { icon: 'settings', summary: 'Synthetic device' },
  };
  defaults.apps[id] = spec;
  defaults.ports[id] = 39990;
  const registry = runtimeRegistry(defaults, { ports: { [id]: 39991 } });
  assert.equal(componentSpec(registry, id).database, 'fixture.sqlite3');
  assert.equal(componentPort(registry, id), 39991);
  assert.throws(() => componentSpec(registry, 'constructor'), /Unknown component/);
  requireGatewayPolicies(registry.apps);
  assert.equal(appPolicy('/apps/' + id + '/', 'GET', { apps: [id], role: 'control' }), null);
  const key = 'a'.repeat(32);
  assert.equal(
    isBackupManifest(
      { id: key, format: 1, createdAt: new Date().toISOString(), apps: [{ id, buildId: key, dataSchema: 1 }] },
      key,
    ),
    true,
  );
  assert.throws(() => runtimeRegistry(defaults, { ports: { [id]: registry.ports.hub } }), /conflicting/);
  assert.throws(
    () =>
      runtimeRegistry(
        {
          ...defaults,
          apps: { ...defaults.apps, [id]: { ...spec, build: { ...spec.build, script: '../Install.ps1' } } },
        },
        {},
      ),
    /manifest/,
  );
  assert.throws(() => requireGatewayPolicies({ ...registry.apps, [id]: { ...spec, gateway: true } }), /permissions/);
});

test('every CI action is pinned to a commit and checkouts keep no credentials', async () => {
  for (const file of ['.github/workflows/windows-quality.yml', '.github/workflows/windows-candidate.yml']) {
    const workflow = await load(file);
    const actions = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map(match => match[1]);
    assert.ok(actions.length, file);
    for (const action of actions) assert.match(action, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/, file);
    // A moving tag or branch would let someone else's push run with this job's token.
    assert.equal(
      workflow.match(/persist-credentials: false/g)?.length,
      actions.filter(action => action.startsWith('actions/checkout@')).length,
      file,
    );
  }
});

test('every TypeScript project takes its strictness from the one base', async () => {
  const ts = (await import('typescript')).default;
  const cwd = fileURLToPath(root);
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => assert.fail(String(error.messageText)) };
  const projects = ts.sys
    .readDirectory(
      cwd,
      ['.json'],
      ['**/node_modules', '**/.*', 'artifacts', '**/dist', '**/target'],
      ['**/tsconfig*.json'],
    )
    .map(path => path.slice(cwd.length).replaceAll('\\', '/'));
  assert.ok(projects.length > 10, projects.join());
  for (const project of projects) {
    const { options } = ts.getParsedCommandLineOfConfigFile(resolve(cwd, project), {}, host);
    assert.equal(options.strict, true, project);
    assert.equal(options.noUncheckedIndexedAccess, true, project);
    const own = JSON.parse(await load(project));
    if (project === 'tsconfig.base.json') continue;
    assert.ok(own.extends, project + ' extends the base');
    for (const name of ['strict', 'noUncheckedIndexedAccess'])
      assert.ok(!Object.hasOwn(own.compilerOptions ?? {}, name), project);
  }
});

test('every product source belongs to a strict checked TypeScript project', async () => {
  const ts = (await import('typescript')).default;
  const cwd = fileURLToPath(root);
  const run = promisify(execFile);
  const options = { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  const { stdout: tracked } = await run('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], options);
  const files = tracked.split('\0');
  // The other projects only hold settings. The linter's project repeats sources without checking them.
  const settings = ['tsconfig.base.json', 'tsconfig.web.json', 'tsconfig.lint.json'];
  const projects = files.filter(file => /(^|\/)tsconfig[\w.]*\.json$/.test(file) && !settings.includes(file));
  const checked = new Set();
  await Promise.all(
    projects.map(async project => {
      const parsed = ts.getParsedCommandLineOfConfigFile(
        resolve(cwd, project),
        {},
        { ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => assert.fail(String(error.messageText)) },
      );
      assert.equal(parsed.options.strict, true, project);
      const { stdout } = await run(
        process.execPath,
        ['node_modules/typescript/bin/tsc', '--project', project, '--listFilesOnly'],
        options,
      );
      for (const line of stdout.trim().split(/\r?\n/)) {
        const file = resolve(cwd, line);
        if (file.includes('node_modules')) continue;
        const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest);
        assert.notEqual(source.checkJsDirective?.enabled, false, file);
        if (!/\.[cm]?js$/.test(file) || parsed.options.checkJs || source.checkJsDirective?.enabled) checked.add(file);
      }
    }),
  );
  const unchecked = files.filter(
    file =>
      /\.[cm]?[jt]sx?$/.test(file) &&
      !/(^|\/)(tests|contract-tests)\/|\.test\./.test(file) &&
      // Tools that were run by hand against one robot. Nothing of HomeHub uses them.
      !file.startsWith('apps/dreame/research/') &&
      // The settings of the linter follow the types of its plugins, which do not agree with each other.
      file !== 'eslint.config.mjs' &&
      // An old name that only starts the module beside it.
      !(file.endsWith('.mjs') && files.includes(file.replace(/mjs$/, 'mts'))) &&
      !checked.has(resolve(cwd, file)),
  );
  assert.deepEqual(unchecked, []);
});
