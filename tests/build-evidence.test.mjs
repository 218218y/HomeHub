import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  findUpdateCi,
  qualityEvidence,
  requireRelativePages,
  sourceEvidence,
  updateCiEvidence,
  validateTestReport,
  verifyComponentTestReport,
  qualityJobs,
} from '../platform/build-evidence.mts';
import { seal } from '../platform/integrity.mts';
import { testWorkspace } from './workspace.mjs';

function setupReport() {
  return {
    format: 2,
    tool: 'node:test',
    version: process.version,
    success: true,
    durationMs: 1.5,
    counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
    passed: [
      [
        'tests/setup.test.mjs',
        'self-contained installer, local ZIP update, matching-build repair and offline uninstall',
      ],
    ],
  };
}

async function cameraReport(version = process.version) {
  const cases = JSON.parse(await readFile(new URL('../scripts/test-suites.json', import.meta.url), 'utf8')).camera;
  const passed = Object.entries(cases).flatMap(([file, names]) => names.map(name => [file, name]));
  const report = { ...setupReport(), version, passed };
  return { ...report, counts: { ...report.counts, tests: passed.length, passed: passed.length } };
}

test('release test evidence rejects skipped required tests, incorrect counts and a different Node version', () => {
  const report = setupReport();
  validateTestReport(report, 'setup');
  assert.throws(
    () => validateTestReport({ ...report, counts: { ...report.counts, tests: 29, skipped: 28 } }, 'setup'),
    /skipped/,
  );
  assert.throws(() => validateTestReport({ ...report, counts: { ...report.counts, tests: 29 } }, 'setup'), /results/);
  assert.throws(() => validateTestReport({ ...report, version: 'v22.0.0' }, 'setup'), /results/);
  assert.throws(() => validateTestReport({ ...report, counts: { ...report.counts, todo: 1 } }, 'setup'), /results/);
});

test('camera release evidence requires the real HEVC decoder test even when all reported tests pass', async () => {
  const report = await cameraReport();
  validateTestReport(report, 'camera');
  const passed = report.passed.filter(([file]) => file !== 'apps/camera/tests/quality-decode.test.mjs');
  assert.equal(passed.length, report.passed.length - 1);
  assert.throws(
    () =>
      validateTestReport(
        { ...report, passed, counts: { ...report.counts, tests: passed.length, passed: passed.length } },
        'camera',
      ),
    /Required camera test missing.*quality-decode/,
  );
});

test('component evidence requires a matching runtime and the report sealed in the manifest', async t => {
  const directory = await testWorkspace(t, 'component-evidence');
  const path = join(directory, 'test-results.json');
  const report = await cameraReport();
  const bytes = JSON.stringify(report);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(
    join(directory, 'release.json'),
    JSON.stringify({ id: 'camera', verification: { report: { format: 2, suite: 'camera', sha256 } } }),
  );
  await writeFile(path, bytes);
  assert.equal((await verifyComponentTestReport(directory, 'camera')).sha256, sha256);
  await writeFile(path, JSON.stringify({ ...report, version: 'v24.0.0' }));
  await assert.rejects(verifyComponentTestReport(directory, 'camera'), /use v24\.0\.0\. Expected v/);
  await writeFile(path, JSON.stringify({ ...report, durationMs: 2 }));
  await assert.rejects(verifyComponentTestReport(directory, 'camera'), /does not match the manifest/);
});

test('release test evidence requires the suite identity, not just a matching total', () => {
  const report = setupReport();
  assert.throws(
    () => validateTestReport({ ...report, passed: [['tests/setup.test.mjs', 'another test']] }, 'setup'),
    /Required setup test/,
  );
  assert.throws(() => validateTestReport(report, 'lifecycle'), /Required lifecycle test/);
  assert.throws(
    () => validateTestReport({ ...report, passed: [['../tests/setup.test.mjs', report.passed[0][1]]] }, 'setup'),
    /Invalid Node test identity/,
  );
  assert.throws(
    () =>
      validateTestReport(
        { ...report, passed: [...report.passed, ...report.passed], counts: { ...report.counts, tests: 2, passed: 2 } },
        'setup',
      ),
    /Duplicate Node test identity/,
  );
});

// The runtime evidence gate remains authoritative: this source-only check catches
// renamed or removed mandatory tests in every release suite, including suites
// that cannot run until the Windows distribution has been assembled.
test('required release test identities match literal declarations in every suite', async () => {
  const { default: ts } = await import('typescript');
  const suites = JSON.parse(await readFile(new URL('../scripts/test-suites.json', import.meta.url), 'utf8'));
  const problems = [];
  for (const [suite, files] of Object.entries(suites)) {
    for (const [file, required] of Object.entries(files)) {
      const source = ts.createSourceFile(
        file,
        await readFile(new URL('../' + file, import.meta.url), 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
      );
      const declarations = new Map();
      const visit = node => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const isTest =
            (ts.isIdentifier(callee) && callee.text === 'test') ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === 'test');
          const name = node.arguments[0];
          if (isTest && name && ts.isStringLiteralLike(name)) {
            declarations.set(name.text, (declarations.get(name.text) ?? 0) + 1);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      const seen = new Set();
      for (const name of required) {
        if (seen.has(name)) problems.push(`${suite}: ${file}: duplicate required identity ${JSON.stringify(name)}`);
        seen.add(name);
        const count = declarations.get(name) ?? 0;
        if (count !== 1)
          problems.push(
            `${suite}: ${file}: expected one literal declaration for ${JSON.stringify(name)}, found ${count}`,
          );
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

// A job that is added to the workflow alone makes every later update distrust its own passing run.
test('an update knows every job of the quality workflow', async () => {
  const workflow = await readFile(new URL('../.github/workflows/windows-quality.yml', import.meta.url), 'utf8');
  const jobs = [
    ...workflow
      .replaceAll('\r', '')
      .split('\njobs:\n')[1]
      .matchAll(/^ {2}([a-z][\w-]*):$/gm),
  ].map(match => match[1]);
  assert.ok(jobs.length > 5);
  assert.deepEqual([...new Set(qualityJobs.map(name => name.split(' (')[0]))].sort(), jobs.sort());
});

// Tests of what protects a device from a wrong or repeated command. A release must
// prove that each of them ran, so a test added to one of these files has to be
// listed in scripts/test-suites.json before this passes.
const safetyTests = {
  platform: ['tests/safety-state.test.mjs', 'tests/device-client.test.mjs', 'tests/candidate-inputs.test.mjs'],
  camera: [
    'apps/camera/tests/camera-power-state.test.mjs',
    'apps/camera/tests/camera-replies.test.mjs',
    'apps/camera/tests/camera-role.test.mjs',
  ],
};

test('every named test in a safety test file is mandatory release evidence', async () => {
  const { default: ts } = await import('typescript');
  const suites = JSON.parse(await readFile(new URL('../scripts/test-suites.json', import.meta.url), 'utf8'));
  const unlisted = [];
  for (const [suite, files] of Object.entries(safetyTests)) {
    for (const file of files) {
      const required = new Set(suites[suite][file] ?? []);
      const source = ts.createSourceFile(
        file,
        await readFile(new URL('../' + file, import.meta.url), 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
      );
      const visit = node => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression,
            name = node.arguments[0];
          const isTest =
            (ts.isIdentifier(callee) && callee.text === 'test') ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === 'test');
          if (isTest && name && ts.isStringLiteralLike(name) && !required.has(name.text))
            unlisted.push(`${suite}: ${file}: ${JSON.stringify(name.text)}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  assert.deepEqual(unlisted, [], unlisted.join('\n'));
});

test('a release is refused when a safety test did not run, although everything that ran passed', async () => {
  const suites = JSON.parse(await readFile(new URL('../scripts/test-suites.json', import.meta.url), 'utf8'));
  for (const [suite, files] of Object.entries(safetyTests)) {
    const complete = Object.entries(suites[suite]).flatMap(([file, names]) => names.map(name => [file, name]));
    const report = passed => ({
      ...setupReport(),
      passed,
      counts: { ...setupReport().counts, tests: passed.length, passed: passed.length },
    });
    validateTestReport(report(complete), suite);
    for (const file of files) {
      assert.throws(
        () => validateTestReport(report(complete.filter(entry => entry[0] !== file)), suite),
        error => error.message.includes(`Required ${suite} test missing from ${file}:`),
        file,
      );
    }
  }
});

test('release test evidence reports every missing mandatory identity', async () => {
  const report = await cameraReport();
  const removed = report.passed.filter(
    ([file]) => file.endsWith('/quality-decode.test.mjs') || file.endsWith('/engine-isolation.test.mjs'),
  );
  assert.equal(removed.length, 2);
  const passed = report.passed.filter(entry => !removed.includes(entry));
  assert.throws(
    () =>
      validateTestReport(
        { ...report, passed, counts: { ...report.counts, tests: passed.length, passed: passed.length } },
        'camera',
      ),
    error => {
      for (const [file, name] of removed) {
        assert.ok(error.message.includes(`Required camera test missing from ${file}: ${JSON.stringify(name)}`));
      }
      return true;
    },
  );
});

test('source evidence is stable across clean Git checkout line endings and detects edits', async t => {
  const folder = await testWorkspace(t, 'build-evidence');
  const original = join(folder, 'original');
  const copy = join(folder, 'copy');
  await mkdir(original);
  const git = async (...args) => (await promisify(execFile)('git', args)).stdout.trim();
  await git('-C', original, 'init', '--quiet');
  await git('-C', original, 'config', 'core.autocrlf', 'false');
  const file = join(original, 'code.txt');
  await writeFile(join(original, '.gitattributes'), '*.txt text\n');
  await writeFile(file, 'first\nsecond\n');
  await git('-C', original, 'add', '.gitattributes', 'code.txt');
  await git(
    '-C',
    original,
    '-c',
    'user.name=HomeHub Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '--no-verify',
    '-m',
    'Initial source',
  );
  const lf = await sourceEvidence(original);
  assert.equal(lf.dirty, false);
  await git('clone', '--quiet', '-c', 'core.autocrlf=true', original, copy);
  const copiedFile = join(copy, 'code.txt');
  assert.equal(await readFile(copiedFile, 'utf8'), 'first\r\nsecond\r\n');
  assert.deepEqual(await sourceEvidence(copy), lf);
  await writeFile(copiedFile, 'first\r\nchanged\r\n');
  const dirty = await sourceEvidence(copy);
  assert.equal(dirty.dirty, true);
  assert.notEqual(dirty.sourceSha256, lf.sourceSha256);
  await git('-C', copy, 'update-index', '--assume-unchanged', 'code.txt');
  await assert.rejects(sourceEvidence(copy), /hidden tracked changes/);
});

test('a Python component manifest preserves a single test suite label', async t => {
  const folder = await testWorkspace(t, 'build-evidence');
  const bundle = join(folder, 'lighting');
  const evidence = join(folder, 'source.json');
  await mkdir(bundle);
  await writeFile(join(bundle, 'fixture.txt'), 'test payload');
  await writeFile(evidence, JSON.stringify(await sourceEvidence()));
  const seal = fileURLToPath(new URL('../platform/seal-build.mts', import.meta.url));
  await promisify(execFile)(process.execPath, [seal, 'lighting', '0.2.1', 'a'.repeat(32), bundle, evidence]);
  const manifest = JSON.parse(await readFile(join(bundle, 'release.json'), 'utf8'));
  assert.deepEqual(manifest.verification.suites, ['Python regression and frozen application build']);
  assert.equal(manifest.gatewayPath, 1);
});

test('a package for the gateway names its files relatively', async t => {
  const folder = await testWorkspace(t, 'build-evidence');
  const write = (name, text) => writeFile(join(folder, 'web', name), text);
  await mkdir(join(folder, 'web'));
  await write(
    'index.html',
    '<a href="/">Home</a><script src="./assets/app.js"></script><a href="//example.com/x">x</a>',
  );
  await write('app.css', "@font-face{src:url('./heebo.woff2'),url(data:font/woff2;base64,AA)}");
  await requireRelativePages(folder);
  for (const [name, text] of [
    ['index.html', '<script type="module" src="/assets/app.js"></script>'],
    ['app.css', '@font-face{src:url("/assets/heebo.woff2")}'],
  ]) {
    await write(name, text);
    await assert.rejects(requireRelativePages(folder), /from the root of the site/, name);
    await write(name, '');
  }
});

const qualityJobNames = [
  'platform-and-camera',
  'windows-browser (device-display)',
  'windows-browser (camera-archive)',
  'source-dev',
  'javascript-lint',
  'python-lint',
  'windows-lint',
  'dreame',
  'dreame-rust',
  'cluster-auth',
  'cluster-database',
  'python-apps (climate)',
  'python-apps (lighting)',
  'python-apps (switcher)',
  'python-apps (aircare)',
  'portable-streams (22.16.0)',
  'portable-streams (24.11.1)',
  'portable-streams (24.22.3)',
];

test('distribution source evidence requires every passing CI lane and report from the package commit', async t => {
  const folder = await testWorkspace(t, 'build-evidence');
  const file = join(folder, 'source-ci.json');
  const commit = 'b'.repeat(40);
  const reports = [
    'platform-camera',
    'windows-browser-device-display',
    'windows-browser-camera-archive',
    'source-dev',
    'javascript-lint',
    'python-lint',
    'windows-lint',
    'dreame',
    'dreame-rust',
    'cluster-auth',
    'cluster-database',
    'python-climate',
    'python-lighting',
    'python-switcher',
    'python-aircare',
    'streams-22.16.0',
    'streams-24.11.1',
    'streams-24.22.3',
  ];
  const report = {
    headSha: commit,
    run: 'https://github.com/example/HomeHub/actions/runs/1234',
    conclusion: 'success',
    jobs: qualityJobNames.map(name => ({ name, conclusion: 'success' })),
    reports: reports.map((name, index) => ({ id: index + 1, name: name + '-' + commit })),
  };
  await writeFile(file, JSON.stringify(report));
  assert.equal((await qualityEvidence(file, commit)).headSha, commit);
  await assert.rejects(qualityEvidence(file, 'a'.repeat(40)), /release commit/);
  await writeFile(file, JSON.stringify({ ...report, jobs: report.jobs.filter(job => job.name !== 'dreame-rust') }));
  await assert.rejects(qualityEvidence(file, commit), /required reports/);
  await writeFile(file, JSON.stringify({ ...report, reports: report.reports.slice(1) }));
  await assert.rejects(qualityEvidence(file, commit), /required reports/);
  await writeFile(file, JSON.stringify({ ...report, reports: report.reports.map(item => ({ ...item, id: 1 })) }));
  await assert.rejects(qualityEvidence(file, commit), /required reports/);
  await writeFile(file, JSON.stringify({ ...report, reports: [...report.reports, { ...report.reports[0], id: 100 }] }));
  await assert.rejects(qualityEvidence(file, commit), /required reports/);
  // Diagnostic artifacts in the same run are allowed, but cannot replace a required report.
  await writeFile(file, JSON.stringify({ ...report, reports: [...report.reports, { name: 'diagnostics', id: 100 }] }));
  assert.equal((await qualityEvidence(file, commit)).headSha, commit);
});

test('update CI requires a successful canonical push and a complete job inventory for the exact commit', async t => {
  const folder = await testWorkspace(t, 'update-ci');
  const file = join(folder, 'update-ci.json');
  const commit = 'b'.repeat(40);
  const runUrl = 'https://github.com/218218y/HomeHub/actions/runs/42';
  const run = {
    id: 42,
    run_attempt: 2,
    html_url: runUrl,
    head_sha: commit,
    head_branch: 'main',
    event: 'push',
    path: '.github/workflows/windows-quality.yml',
    head_repository: { full_name: '218218y/HomeHub' },
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = qualityJobNames.map((name, index) => ({
    name,
    id: index + 1,
    run_id: run.id,
    head_sha: commit,
    run_attempt: index ? 1 : 2,
    status: 'completed',
    conclusion: 'success',
  }));
  jobs[1].name = 'windows-browser (device-display, dreame, apps/climate/package-lock.json)';
  jobs[2].name = 'windows-browser (camera-archive, camera)';
  const calls = [];
  const find = (metadata, results) =>
    findUpdateCi(commit, async url => {
      calls.push(url);
      const value = new URL(url);
      assert.equal(value.origin, 'https://api.github.com');
      if (value.pathname.endsWith('/workflows/windows-quality.yml/runs')) {
        assert.equal(value.searchParams.get('head_sha'), commit);
        return Response.json({ workflow_runs: [metadata] });
      }
      assert.match(value.pathname, /\/runs\/42\/jobs$/);
      return Response.json({ jobs: results });
    });
  const evidence = await find(run, jobs);
  assert.equal(calls.length, 2);
  assert.equal(evidence?.run, runUrl);
  await writeFile(file, JSON.stringify(evidence));
  assert.equal((await updateCiEvidence(file, commit)).attempt, 2);
  await assert.rejects(updateCiEvidence(file, 'a'.repeat(40)), /exact source commit/);
  for (const invalid of [
    { event: 'pull_request' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'topic' },
    { head_repository: { full_name: 'fork/HomeHub' } },
  ]) {
    assert.equal(await find({ ...run, ...invalid }, jobs), null);
  }
  assert.equal(await find(run, jobs.slice(1)), null);
  for (const invalid of [
    { conclusion: 'skipped' },
    { head_sha: 'a'.repeat(40) },
    { run_id: 43 },
    { run_attempt: 3 },
    { name: jobs[1].name },
    { id: jobs[1].id },
  ]) {
    assert.equal(await find(run, [{ ...jobs[0], ...invalid }, ...jobs.slice(1)]), null);
  }
  assert.equal(
    await findUpdateCi(commit, async () => {
      throw new Error('offline');
    }),
    null,
  );
});

// The packaging test performs sequential, isolated Windows PowerShell
// invocations. Budget each invocation separately; the outer deadline also
// covers fixture creation, sealing and cleanup, even under parallel CI load.
const platformVerifyTimeoutMs = 30_000;
const platformVerifyScenarioCount = 9;

test(
  'Windows packaging verifies sealed shadow modules and preserves flat Platform releases',
  {
    skip: process.platform !== 'win32',
    timeout: platformVerifyScenarioCount * platformVerifyTimeoutMs + 30_000,
  },
  async t => {
    const folder = await testWorkspace(t, 'platform-package');
    const bundle = join(folder, 'platform');
    const cluster = join(bundle, 'cluster');
    const agent = join(cluster, 'agent.mts');
    const identity = { id: 'platform', apiVersion: 1, buildId: 'a'.repeat(32) };
    const common = fileURLToPath(new URL('../scripts/Common.ps1', import.meta.url));
    const run = promisify(execFile);
    const verify = async (scenario, expectedError) => {
      let stdout;
      try {
        ({ stdout } = await run(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$ErrorActionPreference = 'Stop'; . $env:HOMEHUB_TEST_COMMON; VerifyPlatform $env:HOMEHUB_TEST_BUNDLE",
          ],
          {
            windowsHide: true,
            timeout: platformVerifyTimeoutMs,
            signal: t.signal,
            env: {
              ...process.env,
              HOMEHUB_TEST_COMMON: common,
              HOMEHUB_TEST_BUNDLE: bundle,
              HOMEHUB_DATA: join(folder, 'data'),
              HOMEHUB_INSTALL: join(folder, 'installed'),
            },
          },
        ));
      } catch (error) {
        // A timeout, cancellation or launch failure is not a package rejection,
        // even if the process wrote the expected text before it was terminated.
        if (!expectedError || error.code !== 1 || error.killed || error.signal || t.signal.aborted) {
          throw new Error(`Platform verification (${scenario}) did not complete as expected: ${error.message}`, {
            cause: error,
          });
        }
        assert.match(error.stderr, expectedError, `Platform verification (${scenario}) rejected for the wrong reason`);
        return;
      }
      assert.equal(expectedError, undefined, `Platform verification (${scenario}) unexpectedly accepted the package`);
      assert.equal(stdout.trim(), identity.buildId, `Platform verification (${scenario}) returned the wrong build ID`);
    };

    await mkdir(bundle);
    await writeFile(join(bundle, 'cli.mjs'), 'entry');
    const fontLicense = join(bundle, 'Heebo-OFL.txt');
    await copyFile(fileURLToPath(new URL('../shared/licenses/Heebo-OFL.txt', import.meta.url)), fontLicense);
    await seal(bundle, identity);
    await verify('flat legacy release');
    const settings = join(folder, 'data', 'state');
    const marker = join(settings, 'cluster-shadow.json');
    await mkdir(settings, { recursive: true });
    await writeFile(marker, 'invalid config still requires shadow support');
    await verify('legacy release with shadow configuration', /requires a compatible Platform package/);
    await unlink(marker);
    await mkdir(cluster);
    await writeFile(agent, 'agent');
    await verify('undeclared shadow directory', /Unexpected platform package entry/);
    await seal(bundle, { ...identity, clusterShadow: 1 });
    await writeFile(marker, '{}');
    await verify('sealed shadow release');
    const enrolled = join(folder, 'installed');
    await mkdir(enrolled);
    await writeFile(join(enrolled, 'cluster-enrollment.json'), '{}');
    await unlink(marker);
    await verify(
      'enrolled installation without enrollment guard',
      /requires a Platform package with enrollment protection/,
    );
    const current = { ...identity, clusterShadow: 1, clusterEnrollmentGuard: 1 };
    await seal(bundle, current);
    await verify('sealed release with enrollment guard');
    const licenses = join(bundle, 'licenses');
    const nestedFontLicense = join(licenses, 'Heebo-OFL.txt');
    await mkdir(licenses);
    await rename(fontLicense, nestedFontLicense);
    await seal(bundle, current);
    await verify('sealed Platform with a nested font license', /Unexpected platform package entry\. Entry: licenses/);
    await rename(nestedFontLicense, fontLicense);
    await rmdir(licenses);
    await seal(bundle, current);
    await writeFile(agent, 'changed');
    await verify('modified shadow agent', /Platform package SHA256 failed/);
    await writeFile(agent, 'agent');
    await mkdir(join(cluster, 'extra'));
    await verify('unexpected nested cluster directory', /Unexpected platform cluster package entry/);
  },
);

test(
  'Windows build plans reject incompatible camera reports and use invariant UTC timestamps',
  {
    skip: process.platform !== 'win32',
    timeout: 40000,
  },
  async t => {
    const folder = await testWorkspace(t, 'build-locale');
    for (const directory of ['scripts', 'config', 'platform']) await mkdir(join(folder, directory));
    for (const script of ['Build-LocalDistribution', 'Build-Tools', 'Common']) {
      await writeFile(
        join(folder, 'scripts', script + '.ps1'),
        await readFile(new URL(`../scripts/${script}.ps1`, import.meta.url)),
      );
    }
    const commit = 'e'.repeat(40);
    const sourceSha256 = 'd'.repeat(64);
    // Keep the Plan on the real build entry point and avoid any network or installation.
    const sha256 = createHash('sha256')
      .update(await readFile(process.execPath))
      .digest('hex');
    await writeFile(
      join(folder, 'config', 'apps.json'),
      JSON.stringify({ apps: { hub: {}, camera: {} }, node: { version: '24.0.0', sha256 } }),
    );
    await writeFile(
      join(folder, 'platform', 'build-evidence.mts'),
      [
        `import { verifyComponentTestReport } from ${JSON.stringify(new URL('../platform/build-evidence.mts', import.meta.url).href)};`,
        `if (process.argv[2] === '--source') console.log(JSON.stringify({ commit: '${commit}', dirty: false, sourceSha256: '${sourceSha256}' }));`,
        "if (process.argv[2] === '--component-test-report') await verifyComponentTestReport(process.argv[3], process.argv[4]);",
      ].join('\n'),
    );
    await writeFile(
      join(folder, 'platform', 'verify-package.mjs'),
      `import ${JSON.stringify(new URL('../platform/verify-package.mts', import.meta.url).href)};`,
    );
    await writeFile(join(folder, 'quality.json'), '{}');
    await writeFile(
      join(folder, 'probe.ps1'),
      [
        "$ErrorActionPreference = 'Stop'",
        "if ($env:HOMEHUB_TEST_CULTURE -eq 'he-IL') {",
        "  $culture = [Globalization.CultureInfo]::new('he-IL')",
        '  $culture.DateTimeFormat.Calendar = [Globalization.HebrewCalendar]::new()',
        "} else { $culture = [Globalization.CultureInfo]::new('en-US') }",
        '[Globalization.CultureInfo]::DefaultThreadCurrentCulture = $culture',
        '[Threading.Thread]::CurrentThread.CurrentCulture = $culture',
        '& "$PSScriptRoot/scripts/Build-LocalDistribution.ps1" -Plan -NodeBinary $env:HOMEHUB_TEST_NODE -QualityReport "$PSScriptRoot/quality.json"',
        '. "$PSScriptRoot/scripts/Common.ps1"',
        'Get-HomeHubBuildTimestamp ([DateTimeOffset]::new(2027,1,1,0,1,2,[TimeSpan]::FromHours(2)))',
      ].join('\n'),
    );

    const artifacts = join(folder, 'artifacts');
    const cameraBuildId = 'a'.repeat(32);
    const cameraBundle = join(artifacts, 'camera-' + cameraBuildId);
    await mkdir(cameraBundle, { recursive: true });
    await writeFile(join(artifacts, 'camera.latest'), 'camera-' + cameraBuildId);
    const run = promisify(execFile);
    const shells = ['powershell.exe'];
    try {
      await run('where.exe', ['pwsh.exe'], { cwd: folder, windowsHide: true });
      shells.unshift('pwsh.exe');
    } catch (error) {
      if (error.code !== 1) throw error;
      t.diagnostic('PowerShell 7 not present. Windows PowerShell is still tested.');
    }
    for (const shell of shells) {
      for (const culture of ['he-IL', 'en-US']) {
        const compatible = culture === 'en-US';
        const report = JSON.stringify(await cameraReport(compatible ? process.version : 'v24.0.0'));
        await writeFile(join(cameraBundle, 'test-results.json'), report);
        await seal(cameraBundle, {
          id: 'camera',
          version: '1.0.0',
          buildId: cameraBuildId,
          apiVersion: 1,
          commit,
          dirty: false,
          testsPassed: true,
          verification: {
            sourceSha256,
            report: { format: 2, suite: 'camera', sha256: createHash('sha256').update(report).digest('hex') },
          },
        });
        const { stdout } = await run(
          shell,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', join(folder, 'probe.ps1')],
          {
            windowsHide: true,
            cwd: folder,
            env: {
              ...process.env,
              HOMEHUB_TEST_CULTURE: culture,
              HOMEHUB_TEST_NODE: process.execPath,
              HOMEHUB_FRESH_BUILD: '0',
              HOMEHUB_DATA: join(folder, 'user-data'),
              HOMEHUB_INSTALL: join(folder, 'installed'),
            },
          },
        );
        const plan = JSON.parse(stdout.split(/\r?\n/).find(line => line.startsWith('{"commit":')));
        assert.equal(plan.commit, commit);
        assert.deepEqual(plan.build, compatible ? ['platform', 'hub'] : ['platform', 'hub', 'camera']);
        const logs = (await readdir(artifacts)).filter(name => name.startsWith('HomeHub-build-'));
        assert.equal(logs.length, 1, `expected a build transcript in ${shell} with ${culture}`);
        assert.match(logs[0], /^HomeHub-build-eeeeeee-[0-9]{8}-[0-9]{6}\.log$/);
        assert.match(stdout, /(?:^|\r?\n)20261231-220102(?:\r?\n|$)/, 'archive timestamp crosses the UTC day');
        await unlink(join(artifacts, logs[0]));
      }
    }
  },
);

test(
  'Go license paths retain Unicode in Windows PowerShell with a legacy console code page',
  {
    skip: process.platform !== 'win32',
    timeout: 75000,
  },
  async t => {
    const folder = await testWorkspace(t, 'build-evidence');
    const name = 'רישיון Go';
    const module = join(folder, name);
    const fallback = join(folder, 'fallback tools');
    await mkdir(module);
    await mkdir(fallback);
    await writeFile(join(fallback, 'go.exe'), 'A lower-priority Go installation should never be started.');
    await writeFile(join(module, 'go.mod'), 'module example.invalid/license\n\ngo 1.23.0\n');
    await writeFile(join(module, 'LICENSE'), 'license fixture');
    await writeFile(
      join(folder, 'go.mod'),
      'module example.invalid/fixture\n\ngo 1.23.0\n' +
        `\nrequire example.invalid/license v1.0.0\nreplace example.invalid/license => "./${name}"\n`,
    );
    const script = join(folder, 'license-test.ps1');
    await writeFile(
      script,
      [
        "$ErrorActionPreference = 'Stop'",
        '[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437)',
        '. $env:HOMEHUB_TEST_GO_HELPER',
        "$resolved = Get-GoModuleDirectory -WorkingDirectory $PSScriptRoot -Module 'example.invalid/license'",
        "if ($resolved -cne $env:HOMEHUB_TEST_GO_MODULE -or (Get-Content -LiteralPath (Join-Path $resolved 'LICENSE') -Raw) -ne 'license fixture') { throw 'Wrong module license path.' }",
        "if ([Console]::OutputEncoding.CodePage -ne 437) { throw 'The console code page changed.' }",
      ].join('\n'),
    );
    await promisify(execFile)('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], {
      cwd: folder,
      windowsHide: true,
      timeout: 60000,
      env: {
        ...process.env,
        GOWORK: 'off',
        GOPROXY: 'off',
        GOTOOLCHAIN: 'local',
        PATH: process.env.PATH + delimiter + fallback,
        HOMEHUB_TEST_GO_HELPER: fileURLToPath(
          new URL('../apps/camera/build/Get-GoModuleDirectory.ps1', import.meta.url),
        ),
        HOMEHUB_TEST_GO_MODULE: module,
      },
    });
  },
);

test('npm build cache rejects changed package bytes, locks and missing native dependencies', async t => {
  const directory = await testWorkspace(t, 'npm-build-cache');
  const modules = join(directory, 'node_modules');
  const packagePath = join(modules, 'example');
  const nativePath = join(modules, 'native-example');
  const checker = fileURLToPath(new URL('../scripts/dev/dependencies.mts', import.meta.url));
  const run = promisify(execFile);
  const check = async (...args) => (await run(process.execPath, [checker, directory, ...args])).stdout.trim();
  await mkdir(packagePath, { recursive: true });
  await mkdir(nativePath);
  const entry = { version: '1.0.0', resolved: 'https://example.invalid/example.tgz', integrity: 'sha512-example' };
  const native = { ...entry, optional: true, os: [process.platform], cpu: [process.arch] };
  const packages = { 'node_modules/example': entry, 'node_modules/native-example': native };
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': {},
      ...packages,
      'node_modules/foreign-example': { ...entry, optional: true, os: ['never-this-platform'] },
    },
  };
  const manifestPath = join(directory, 'package.json');
  const lockPath = join(directory, 'package-lock.json');
  const installedPath = join(modules, '.package-lock.json');
  await writeFile(manifestPath, JSON.stringify({ name: 'fixture', dependencies: { example: '1.0.0' } }));
  await writeFile(lockPath, JSON.stringify(lock));
  await writeFile(installedPath, JSON.stringify({ packages }));
  await writeFile(join(packagePath, 'package.json'), JSON.stringify({ version: entry.version }));
  await writeFile(join(nativePath, 'package.json'), JSON.stringify({ version: native.version }));
  const source = join(packagePath, 'index.js');
  await writeFile(source, 'export default 1');
  assert.equal(await check(), '');
  await check('--stamp');
  const receipt = await check();
  assert.match(receipt, /^[a-f0-9]{64}$/);
  await mkdir(join(modules, '.vite'));
  await writeFile(join(modules, '.vite', 'generated.js'), 'generated');
  assert.equal(await check(), receipt);
  await writeFile(source, 'export default 2');
  assert.equal(await check(), '');
  await writeFile(source, 'export default 1');
  assert.equal(await check(), receipt);
  await writeFile(lockPath, JSON.stringify(lock) + '\n');
  assert.equal(await check(), '');
  await writeFile(lockPath, JSON.stringify(lock));
  await writeFile(installedPath, JSON.stringify({ packages: { 'node_modules/example': entry } }));
  assert.equal(await check(), '');
  await assert.rejects(check('--stamp'), /do not match the npm lockfile/);
  await writeFile(installedPath, JSON.stringify({ packages }));
  await unlink(join(nativePath, 'package.json'));
  assert.equal(await check(), '');
});

test('npm build cache covers every workspace, its own packages and its link', async t => {
  const scratch = await testWorkspace(t, 'npm-workspace-cache');
  const directory = join(scratch, 'checkout');
  const other = join(scratch, 'other');
  const modules = join(directory, 'node_modules');
  const workspace = join(directory, 'apps/example');
  const link = join(modules, 'example-app');
  const checker = fileURLToPath(new URL('../scripts/dev/dependencies.mts', import.meta.url));
  const run = promisify(execFile);
  const check = async (...args) => (await run(process.execPath, [checker, directory, ...args])).stdout.trim();
  await mkdir(modules, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(other);
  const packages = {
    'apps/example': { name: 'example-app', version: '1.0.0' },
    'node_modules/example-app': { resolved: 'apps/example', link: true },
  };
  const manifest = JSON.stringify({ name: 'example-app', version: '1.0.0' });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'fixture', workspaces: ['apps/example'] }));
  await writeFile(join(directory, 'package-lock.json'), JSON.stringify({ packages: { '': {}, ...packages } }));
  await writeFile(join(modules, '.package-lock.json'), JSON.stringify({ packages }));
  await writeFile(join(workspace, 'package.json'), manifest);
  await writeFile(join(other, 'package.json'), manifest);
  await symlink(workspace, link, 'junction');
  await check('--stamp');
  const receipt = await check();
  assert.match(receipt, /^[a-f0-9]{64}$/);

  // The sources of an application are not installed packages; its manifest is.
  await writeFile(join(workspace, 'index.js'), 'export default 1');
  assert.equal(await check(), receipt);
  await writeFile(join(workspace, 'package.json'), manifest + '\n');
  assert.equal(await check(), '');
  await writeFile(join(workspace, 'package.json'), manifest);
  assert.equal(await check(), receipt);

  // An older installation left React in the application's folder, where it wins.
  const left = join(workspace, 'node_modules/react');
  await mkdir(left, { recursive: true });
  await writeFile(join(left, 'index.js'), 'old copy');
  assert.equal(await check(), '');
  await rm(join(workspace, 'node_modules'), { recursive: true });
  assert.equal(await check(), receipt);

  // A copied checkout keeps links to the original one.
  await rm(link);
  await symlink(other, link, 'junction');
  assert.equal(await check(), '');
  await assert.rejects(check('--stamp'), /do not match the npm lockfile/);
  await rm(link);
  await symlink(workspace, link, 'junction');
  assert.equal(await check(), receipt);

  // Any other link may lead outside the checkout.
  await symlink(other, join(modules, 'foreign'), 'junction');
  await assert.rejects(check(), /Refusing linked npm dependency: foreign/);
});

test(
  'Windows Cargo cache namespaces are stable, isolated by toolchain and reject junctions',
  {
    skip: process.platform !== 'win32',
    timeout: 30000,
  },
  async t => {
    // Exercise Unicode paths even on an English-only Windows CI account.
    const scratch = await testWorkspace(t, 'cargo-cache');
    const directory = join(scratch, 'מטמון Cargo');
    await mkdir(directory);
    const helper = fileURLToPath(new URL('../scripts/Build-Cache.ps1', import.meta.url));
    const script = join(directory, 'probe.ps1');
    await writeFile(
      script,
      [
        'param([string]$Helper, [string]$Workspace, [string]$Identity)',
        '$ErrorActionPreference = "Stop"',
        '. $Helper',
        '$originalEncoding = [Console]::OutputEncoding',
        'try {',
        '    [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437)',
        '    $cache = Get-HomeHubDreameCargoCache $Workspace $Identity',
        '    if (!(Test-Path -LiteralPath $cache -PathType Container)) { throw "Cargo cache was not created." }',
        // Windows PowerShell 5.1 can encode stdout using a legacy console code page.
        // Transfer the exact .NET path as UTF-8 bytes inside an ASCII-only envelope.
        '    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cache))',
        '} finally { [Console]::OutputEncoding = $originalEncoding }',
      ].join('\n'),
    );
    const run = promisify(execFile);
    const cache = async identity => {
      const { stdout } = await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-Helper',
          helper,
          '-Workspace',
          directory,
          '-Identity',
          identity,
        ],
        { windowsHide: true },
      );
      const encoded = stdout.trim();
      const bytes = Buffer.from(encoded, 'base64');
      assert.equal(bytes.toString('base64'), encoded, 'Cargo cache probe must return one base64 path');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    };
    const fs = await import('node:fs/promises');
    const first = await cache('toolchain A');
    assert.equal(await cache('toolchain A'), first);
    const second = await cache('toolchain B');
    assert.notEqual(first, second);
    for (const path of [first, second]) {
      assert.equal(join(path, '..', '..', '..', '..'), join(directory, 'artifacts'));
      assert.equal(await fs.realpath(path), path);
      assert.ok((await fs.lstat(path)).isDirectory());
    }
    await fs.rm(first, { recursive: true });
    const outside = join(directory, 'other');
    await mkdir(outside);
    await fs.symlink(outside, first, 'junction');
    await assert.rejects(cache('toolchain A'), /Refusing linked or invalid Cargo cache/);
  },
);

test(
  'ffprobe smoke check waits for native exit and rejects a misleading banner',
  {
    skip: process.platform !== 'win32',
    timeout: 75000,
  },
  async t => {
    const scratch = await testWorkspace(t, 'ffprobe-smoke');
    const folder = join(scratch, 'בדיקת ffprobe');
    await mkdir(folder);
    const executable = join(folder, 'ffprobe.exe');
    const source = join(folder, 'probe.cs');
    const marker = join(folder, 'completed.txt');
    const helper = fileURLToPath(new URL('../scripts/Assert-FFprobe.ps1', import.meta.url));
    // Use a real native invocation, not a PowerShell function or mocked exit code.
    // The first line appears before the process has done its work or chosen its exit.
    await writeFile(
      source,
      `using System;
using System.IO;
using System.Threading;
class Probe {
  static int Main(string[] args) {
    if (args.Length != 1 || args[0] != "-version") return 9;
    string mode = Environment.GetEnvironmentVariable("HOMEHUB_TEST_PROBE_MODE");
    if (mode != "empty") {
      Console.WriteLine(mode == "wrong" ? "other program" : "ffprobe version 9.0.2-fixture");
      Console.Out.Flush();
      Thread.Sleep(250);
      Console.WriteLine("additional build configuration");
    }
    File.WriteAllText(Environment.GetEnvironmentVariable("HOMEHUB_TEST_PROBE_MARKER"), mode);
    return mode == "failure" ? 7 : 0;
  }
}`,
    );
    const run = promisify(execFile);
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    await run(compiler, ['/nologo', '/target:exe', '/platform:x64', `/out:${executable}`, source], {
      windowsHide: true,
    });
    const shells = ['powershell.exe'];
    try {
      await run('where.exe', ['pwsh.exe'], { windowsHide: true });
      shells.push('pwsh.exe');
    } catch (error) {
      if (error.code !== 1) throw error;
      t.diagnostic('PowerShell 7 not present. Windows PowerShell is still tested.');
    }
    for (const shell of shells) {
      const probe = mode =>
        run(
          shell,
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            helper,
            '-Executable',
            executable,
          ],
          {
            cwd: folder,
            windowsHide: true,
            timeout: 15000,
            env: { ...process.env, HOMEHUB_TEST_PROBE_MODE: mode, HOMEHUB_TEST_PROBE_MARKER: marker },
          },
        );
      for (const mode of ['success', 'failure', 'wrong', 'empty']) {
        if (mode === 'success') {
          assert.equal((await probe(mode)).stdout.trim(), 'ffprobe version 9.0.2-fixture');
        } else {
          const expected = mode === 'failure' ? /exit code 7/ : /unexpected version banner/;
          await assert.rejects(probe(mode), error => {
            assert.notEqual(error.code, 0);
            assert.match(error.stderr, expected);
            return true;
          });
        }
        assert.equal(
          await readFile(marker, 'utf8'),
          mode,
          `${shell}: native process must finish before validating ${mode}`,
        );
        await unlink(marker);
      }
    }
  },
);

test('dirty source evidence rejects content changes that leave Git status unchanged', async t => {
  const root = await testWorkspace(t, 'dirty-source-race');
  const git = (...args) => promisify(execFile)('git', ['-C', root, ...args]);
  await git('init', '--quiet');
  await writeFile(join(root, 'a.txt'), 'first');
  await writeFile(join(root, 'b.txt'), 'second');
  await git('add', '.');
  await git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '--no-verify',
    '-m',
    'baseline',
  );
  await writeFile(join(root, 'a.txt'), 'dirty A');
  const fs = (await import('node:fs')).promises;
  const stat = fs.lstat.bind(fs);
  let changed = false;
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (!changed && path === join(root, 'b.txt')) {
      changed = true;
      await writeFile(join(root, 'a.txt'), 'dirty B');
    }
    return stat(path, ...args);
  });
  await assert.rejects(sourceEvidence(root), /source changed/i);
  assert.ok(changed);
});
