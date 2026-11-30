import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './integrity.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8' });

export async function sourceEvidence() {
  const commit = git('rev-parse', 'HEAD').trim();
  const status = git('status', '--porcelain=v1', '-z');
  const names = [...new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean))].sort();
  const hash = createHash('sha256');
  for (const name of names) {
    const path = join(root, name);
    const stat = await fs.lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const content = !stat ? 'missing' : stat.isSymbolicLink() ? 'link:' + await fs.readlink(path) : await sha256(path);
    hash.update(JSON.stringify([name, content]) + '\n');
  }
  if (commit !== git('rev-parse', 'HEAD').trim() || status !== git('status', '--porcelain=v1', '-z')) {
    throw new Error('The source changed while its digest was being captured.');
  }
  return { commit, dirty: Boolean(status), sourceSha256: hash.digest('hex') };
}

const cases = JSON.parse(await fs.readFile(new URL('../scripts/test-suites.json', import.meta.url), 'utf8'));
const pythonSuites = ['Python regression and frozen application build'];
const componentSuites = {
  platform: ['Node syntax', 'TypeScript strict check', 'Platform regression', 'Windows compilation and ffprobe smoke'],
  hub: ['Node syntax', 'Hub TypeScript and frontend build'],
  camera: ['Camera Node regression', 'Go device regression'],
  dreame: ['Rust engine regression', 'Web browser regression'],
  climate: pythonSuites,
  lighting: pythonSuites,
  switcher: pythonSuites,
};

export function buildSuites(component) {
  if (!Object.hasOwn(componentSuites, component)) throw new Error('Unknown build evidence component.');
  return [...componentSuites[component]];
}

export function validateTestReport(report, suite, version = process.version) {
  const counts = report?.counts;
  if (!Object.hasOwn(cases, suite)) throw new Error('Unknown release test suite.');
  if (report?.format !== 2 || report.tool !== 'node:test' || report.version !== version || report.success !== true || !counts ||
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
  for (const [file, required] of Object.entries(cases[suite])) {
    const found = identified.get(file);
    if (!found || required.some(name => !found.has(name))) throw new Error(`Required ${suite} test missing from ${file}.`);
  }
}

export async function testEvidence(path, suite) {
  const bytes = await fs.readFile(path);
  const report = JSON.parse(bytes);
  validateTestReport(report, suite);
  const { format, tool, version, counts, durationMs, success } = report;
  return { format, suite, tool, version, counts, durationMs, success, sha256: createHash('sha256').update(bytes).digest('hex') };
}

if (import.meta.main) {
  if (process.argv[2] === '--test-report') console.log(JSON.stringify(await testEvidence(process.argv[3], process.argv[4])));
  else await fs.writeFile(process.argv[2], JSON.stringify(await sourceEvidence()), { flag: 'wx' });
}
