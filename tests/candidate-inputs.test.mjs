// The Windows candidate workflow is the only run that builds and verifies the
// installer. A source file that falls outside its path filter can ship unbuilt.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const workflow = readFileSync(
  new URL('../.github/workflows/windows-candidate.yml', import.meta.url),
  'utf8',
).replaceAll('\r\n', '\n');

function pathsFor(event) {
  const block = workflow.match(
    new RegExp(`\\n  ${event}:\\n(?:    .*\\n|      .*\\n)*?    paths:\\n((?:      .*\\n)+)`),
  );
  assert.ok(block, event + ' has a path filter');
  return [...block[1].matchAll(/^ {6}- '([^']+)'$/gm)].map(match => match[1]);
}

function expression(glob) {
  const source = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*/g, token => (token === '**/' ? '(?:.*/)?' : token === '**' ? '.*' : '[^/]*'));
  return new RegExp(`^${source}$`);
}

// GitHub applies the patterns in order and the last one that matches decides.
function triggers(patterns, path) {
  let selected = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (expression(negated ? pattern.slice(1) : pattern).test(path)) selected = !negated;
  }
  return selected;
}

const patterns = pathsFor('pull_request');

test('main and pull requests qualify the same inputs', () => {
  assert.deepEqual(pathsFor('push'), patterns);
});

test('a change to any shipped component builds the installer', () => {
  for (const path of [
    'apps/dreame/services/dreame-engine/src/voice.rs',
    'apps/climate/backend/controller.py',
    'apps/aircare/devices.py',
    'apps/switcher/control.py',
    'apps/camera/public/live-session.js',
    'apps/camera/device-service.mts',
    'shared/node/atomic-json.mts',
    'shared/python/local_home/local_home/scheduler.py',
    'platform/safety-state.mts',
    'hub/server.mts',
    'config/apps.json',
    'config/home.json',
    'windows/Build.ps1',
    'scripts/Build.ps1',
    'Install.cmd',
    'package-lock.json',
  ])
    assert.ok(triggers(patterns, path), path);
});

test('documentation, research and separately tested sources do not', () => {
  for (const path of [
    'README.md',
    'docs/refactor-status.md',
    'apps/dreame/docs/coordinated-run-states.md',
    'apps/dreame/research/camera/probe-media.mjs',
    'apps/dreame/contract-tests/api.test.mjs',
    'apps/camera/tests/live-session.test.mjs',
    'tests/gateway.test.mjs',
    'supabase/migrations/20261216003800_cluster_dst_range_end.sql',
    'cloud-web/index.html',
    'Dev.cmd',
  ])
    assert.ok(!triggers(patterns, path), path);
});

test('every tracked file that does not build the installer is excluded for a known reason', t => {
  let files;
  try {
    files = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return t.skip('not a Git checkout');
  }
  // Kept apart from the workflow on purpose: a new negation there that drops a
  // shipped file has to be justified here as well.
  const reasons = [
    /^(?:\.github|docs|supabase|tests|cloud-web)\//,
    /^(?:\.gitignore|Dev\.cmd)$/,
    /^scripts\/[^/]+\.bat$/,
    /\.md$/,
    /^apps\/[^/]+\/(?:tests|docs)\//,
    /^apps\/dreame\/(?:contract-tests|research)\//,
    /^shared\/python\/local_home\/tests\//,
    /^scripts\/dev\//,
    /^(?:\.git-blame-ignore-revs|\.prettierrc\.json|pyproject\.toml|eslint\.config\.mjs|tsconfig\.lint\.json)$/,
  ];
  const unexplained = files
    .split('\0')
    .filter(Boolean)
    .filter(path => !triggers(patterns, path) && !reasons.some(reason => reason.test(path)));
  assert.deepEqual(unexplained, [], 'These files would ship without an installer build');
});

test('every tracked top-level entry has been classified', t => {
  let files;
  try {
    files = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return t.skip('not a Git checkout');
  }
  const shipped = new Set([
    '.gitattributes',
    'package.json',
    'package-lock.json',
    'tsconfig.base.json',
    'tsconfig.platform.json',
    'tsconfig.web.json',
    'apps',
    'config',
    'hub',
    'platform',
    'scripts',
    'shared',
    'windows',
    'Install.cmd',
    'Manage.cmd',
    'Start.cmd',
    'Update.cmd',
    'Build-HomeHub.cmd',
  ]);
  const separate = new Set([
    '.github',
    '.git-blame-ignore-revs',
    '.gitignore',
    'README.md',
    'docs',
    'supabase',
    'tests',
    'cloud-web',
    'Dev.cmd',
    '.prettierrc.json',
    'eslint.config.mjs',
    'pyproject.toml',
    'tsconfig.lint.json',
  ]);
  const unknown = [
    ...new Set(
      files
        .split('\0')
        .filter(Boolean)
        .map(path => path.split('/')[0]),
    ),
  ].filter(entry => !shipped.has(entry) && !separate.has(entry));
  assert.deepEqual(unknown, [], 'Decide whether these entries change the installer and update windows-candidate.yml');
});

/** The files that one entry loads when it starts, through every relative import. */
function loadedBy(entry) {
  const seen = new Set();
  const visit = file => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, name] of readFileSync(file, 'utf8').matchAll(
      /^(?:(?:import|export)\s(?!\s*type\b)[^;]*?\bfrom\s+|import\s+)'(\.[^']+)'/gm,
    )) {
      const target = join(dirname(file), name);
      assert.ok(existsSync(target), `${relative(root, file)} loads ${name}`);
      visit(target);
    }
  };
  visit(join(root, entry));
  return [...seen].map(file => relative(root, file).replaceAll('\\', '/'));
}

// The package of an application is one flat folder. A module that a source file loads from
// another folder has to be copied by name, or the installed service ends as it starts.
test('the home page and camera packages hold every module that their services load', () => {
  const build = readFileSync(join(root, 'scripts/Build.ps1'), 'utf8');
  for (const [component, entry, whole] of [
    ['hub', 'hub/server.mts', /^$/],
    ['camera', 'apps/camera/server.mts', /^apps\/camera\/(?:public\/)?[^/]+$/],
  ]) {
    const steps = build.slice(build.indexOf(`            '${component}' {`)).split(/\n {12}\}/)[0];
    const copied = new Set([...steps.matchAll(/[\w.-]+\.(?:mts|js)(?=")/g)].map(match => match[0]));
    const missing = loadedBy(entry).filter(file => !whole.test(file) && !copied.has(basename(file)));
    assert.deepEqual(missing, [], component + ' package');
  }
});
