import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './integrity.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function sourceEvidence(directory = root) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: directory, encoding: 'utf8' });
  const commit = git('rev-parse', 'HEAD').trim();
  const readStatus = () => git('-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=all', '-z');
  const status = readStatus();
  const flags = git('ls-files', '-v', '-z');
  if (flags.split('\0').some(entry => /^[a-zS] /.test(entry))) {
    throw new Error('Source verification requires a full checkout without hidden tracked changes.');
  }
  const dirtyDigest = async () => {
    const hash = createHash('sha256');
    const names = [...new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean))].sort();
    for (const name of names) {
      const path = join(directory, name);
      const stat = await fs.lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      const content = !stat ? 'missing' : stat.isSymbolicLink() ? 'link:' + await fs.readlink(path) : await sha256(path);
      hash.update(JSON.stringify([name, content]) + '\n');
    }
    return hash.digest('hex');
  };
  let sourceSha256;
  if (!status) {
    // File modes, names and content identities are independent of checkout line endings.
    sourceSha256 = createHash('sha256').update('homehub-committed-tree-v1\0')
      .update(git('ls-tree', '-rz', '--full-tree', commit)).digest('hex');
  } else {
    // Porcelain only describes *which* paths changed, not their current bytes.
    // Capture a second inventory/digest so edits within a dirty path cannot
    // silently produce a mixed source fingerprint while its status stays fixed.
    sourceSha256 = await dirtyDigest();
    if (sourceSha256 !== await dirtyDigest()) throw new Error('The source changed while its digest was being captured.');
  }
  if (commit !== git('rev-parse', 'HEAD').trim() || status !== readStatus() || flags !== git('ls-files', '-v', '-z')) {
    throw new Error('The source changed while its digest was being captured.');
  }
  return { commit, dirty: Boolean(status), sourceSha256 };
}

const cases = JSON.parse(await fs.readFile(new URL('../scripts/test-suites.json', import.meta.url), 'utf8'));
const registry = JSON.parse(await fs.readFile(new URL('../config/apps.json', import.meta.url), 'utf8'));
const pythonComponents = Object.entries(registry.apps).filter(([, spec]) => spec.adapter === 'python').map(([id]) => id);
const pythonSuites = ['Python regression and frozen application build'];
const componentSuites = {
  platform: ['Node syntax', 'TypeScript strict check', 'Platform regression', 'Windows compilation and ffprobe smoke'],
  hub: ['Node syntax', 'Hub TypeScript and frontend build'],
  camera: ['Camera Node regression', 'Go device regression'],
  dreame: ['Rust engine regression', 'Web browser regression'],
  ...Object.fromEntries(pythonComponents.map(id => [id, pythonSuites])),
};

export function buildSuites(component) {
  if (!Object.hasOwn(componentSuites, component)) throw new Error('Unknown build evidence component.');
  return [...componentSuites[component]];
}

const qualityReports = new Map([
  ['platform-and-camera', 'platform-camera'],
  ['windows-browser (device-display)', 'windows-browser-device-display'],
  ['windows-browser (camera-archive)', 'windows-browser-camera-archive'],
  ['source-dev', 'source-dev'],
  ['dreame', 'dreame'],
  ['dreame-rust', 'dreame-rust'],
  ['cluster-auth', 'cluster-auth'],
  ['cluster-database', 'cluster-database'],
  ...['22.16.0', '24.11.1', registry.node.version].map(version => ['portable-streams (' + version + ')', 'streams-' + version]),
  ...pythonComponents.map(component => ['python-apps (' + component + ')', 'python-' + component]),
]);

const qualityJobAliases = new Map([
  ['windows-browser (device-display, dreame, apps/climate/package-lock.json)', 'windows-browser (device-display)'],
  ['windows-browser (camera-archive, camera)', 'windows-browser (camera-archive)'],
]);

function hasPassingQualityJobs(jobs) {
  if (!Array.isArray(jobs) || jobs.length !== qualityReports.size) return false;
  const names = jobs.map(job => qualityJobAliases.get(job?.name) ?? job?.name);
  return new Set(names).size === qualityReports.size &&
    names.every((name, index) => qualityReports.has(name) && jobs[index].conclusion === 'success');
}

export async function qualityEvidence(path, commit) {
  const bytes = await fs.readFile(path);
  const report = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const { headSha, run, conclusion, jobs, reports } = report ?? {};
  const expectedReports = new Set(Array.from(qualityReports.values(), prefix => prefix + '-' + commit));
  const requiredReports = Array.isArray(reports) ? reports.filter(item => expectedReports.has(item?.name)) : [];
  if (headSha !== commit || !/^[a-f0-9]{40}$/.test(commit) || conclusion !== 'success' ||
      typeof run !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(run) ||
      !hasPassingQualityJobs(jobs) ||
      requiredReports.length !== expectedReports.size ||
      new Set(requiredReports.map(item => item.name)).size !== expectedReports.size ||
      new Set(requiredReports.map(item => item.id)).size !== expectedReports.size ||
      !requiredReports.every(item => Number.isSafeInteger(item.id) && item.id > 0)) {
    throw new Error('Source CI evidence does not match the release commit or required reports.');
  }
  return { headSha, run, sha256: createHash('sha256').update(bytes).digest('hex') };
}

const repository = '218218y/HomeHub';
const qualityWorkflow = 'windows-quality.yml';
const actionsApi = 'https://api.github.com/repos/' + repository + '/actions';
const qualityRunUrl = id => 'https://github.com/' + repository + '/actions/runs/' + id;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

export function validateUpdateCi(record, commit) {
  const { headSha, run, runId, attempt, conclusion, jobs } = record ?? {};
  if (!/^[a-f0-9]{40}$/.test(commit) || headSha !== commit || conclusion !== 'success' ||
      !positiveInteger(runId) || !positiveInteger(attempt) || run !== qualityRunUrl(runId) ||
      !hasPassingQualityJobs(jobs) || new Set(jobs.map(job => job.id)).size !== jobs.length ||
      !jobs.every(job => job.headSha === commit && positiveInteger(job.id) &&
        positiveInteger(job.attempt) && job.attempt <= attempt)) {
    throw new Error('Update CI evidence does not cover the exact source commit and all required jobs.');
  }
  return { headSha, run, attempt };
}

// A PR run may test a synthetic merge commit. Only canonical pushes attest
// the identical source tree that Update will build.
export async function findUpdateCi(commit, fetchResponse = fetch) {
  if (!/^[a-f0-9]{40}$/.test(commit)) return null;
  const signal = AbortSignal.timeout(8000);
  const get = async path => {
    const response = await fetchResponse(actionsApi + path, {
      signal, redirect: 'error', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HomeHub-Update' },
    });
    if (!response.ok) throw new Error('GitHub Actions metadata is unavailable.');
    return response.json();
  };
  try {
    const { workflow_runs } = await get('/workflows/' + qualityWorkflow + '/runs?branch=main&event=push&head_sha=' + commit);
    const run = workflow_runs?.[0];
    if (run?.head_sha !== commit || run.head_branch !== 'main' || run.event !== 'push' ||
        run.path !== '.github/workflows/' + qualityWorkflow || run.head_repository?.full_name !== repository ||
        run.status !== 'completed' || run.conclusion !== 'success' || !positiveInteger(run.id) ||
        !positiveInteger(run.run_attempt) || run.html_url !== qualityRunUrl(run.id)) return null;
    const { jobs } = await get('/runs/' + run.id + '/jobs?filter=latest&per_page=100');
    if (!Array.isArray(jobs) || jobs.some(job => job?.run_id !== run.id || job.status !== 'completed')) return null;
    const record = {
      headSha: commit, run: run.html_url, runId: run.id, attempt: run.run_attempt, conclusion: run.conclusion,
      jobs: jobs.map(job => ({ name: job.name, id: job.id, conclusion: job.conclusion,
        headSha: job.head_sha, attempt: job.run_attempt })),
    };
    validateUpdateCi(record, commit);
    return record;
  } catch {
    return null;
  }
}

export async function updateCiEvidence(path, commit) {
  const bytes = await fs.readFile(path);
  return { ...validateUpdateCi(JSON.parse(bytes), commit), sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function validateTestReport(report, suite, version = process.version) {
  const counts = report?.counts;
  if (!Object.hasOwn(cases, suite)) throw new Error('Unknown release test suite.');
  if (typeof report?.version === 'string' && report.version !== version) {
    throw new Error(`Node test results for ${suite} use ${report.version}. Expected ${version}.`);
  }
  if (report?.format !== 2 || report.tool !== 'node:test' || typeof report.version !== 'string' || report.success !== true || !counts ||
      !Number.isSafeInteger(counts.passed) || counts.passed < 1 || counts.tests !== counts.passed ||
      ['failed', 'cancelled', 'skipped', 'todo'].some(key => counts[key] !== 0) ||
      !Number.isFinite(report.durationMs) || report.durationMs < 0 ||
      !Array.isArray(report.passed) || report.passed.length !== counts.passed) {
    throw new Error('Missing, skipped, or unsuccessful Node test results.');
  }
  const identified = new Map();
  for (const entry of report.passed) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string' ||
        !/^(?:[\w.-]+\/)+[\w.-]+\.test\.mjs$/.test(entry[0]) || entry[0].split('/').some(part => part === '..' || part === '.') || !entry[1]) {
      throw new Error('Invalid Node test identity.');
    }
    const [file, name] = entry;
    if (!identified.has(file)) identified.set(file, new Set());
    const names = identified.get(file);
    if (names.has(name)) throw new Error('Duplicate Node test identity.');
    names.add(name);
  }
  const missing = [];
  for (const [file, required] of Object.entries(cases[suite])) {
    const found = identified.get(file);
    for (const name of required) {
      if (!found?.has(name)) missing.push(`Required ${suite} test missing from ${file}: ${JSON.stringify(name)}`);
    }
  }
  if (missing.length) throw new Error(missing.join('\n'));
}

export async function testEvidence(path, suite) {
  const bytes = await fs.readFile(path);
  const report = JSON.parse(bytes);
  validateTestReport(report, suite);
  const { format, tool, version, counts, durationMs, success } = report;
  return { format, suite, tool, version, counts, durationMs, success, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function verifyComponentTestReport(directory, id) {
  if (id !== 'platform' && id !== 'camera') throw new Error('Unknown component test report suite.');
  const manifest = JSON.parse(await fs.readFile(join(directory, 'release.json'), 'utf8'));
  const expected = manifest?.verification?.report;
  if (manifest?.id !== id || expected?.format !== 2 || expected.suite !== id) {
    throw new Error(`Rebuild ${id} with its verified test report.`);
  }
  const report = await testEvidence(join(directory, 'test-results.json'), id);
  if (report.sha256 !== expected.sha256) throw new Error(`The verified test report for ${id} does not match the manifest.`);
  return report;
}

if (import.meta.main) {
  if (process.argv[2] === '--test-report') console.log(JSON.stringify(await testEvidence(process.argv[3], process.argv[4])));
  else if (process.argv[2] === '--component-test-report') await verifyComponentTestReport(process.argv[3], process.argv[4]);
  else if (process.argv[2] === '--quality-report') console.log(JSON.stringify(await qualityEvidence(process.argv[3], process.argv[4])));
  else if (process.argv[2] === '--find-update-ci') console.log(JSON.stringify(await findUpdateCi(process.argv[3])));
  else if (process.argv[2] === '--source') console.log(JSON.stringify(await sourceEvidence()));
  else await fs.writeFile(process.argv[2], JSON.stringify(await sourceEvidence()), { flag: 'wx' });
}
