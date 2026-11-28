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

export async function testEvidence(path) {
  const report = JSON.parse(await fs.readFile(path, 'utf8'));
  const counts = report?.counts;
  if (report?.format !== 1 || report.tool !== 'node:test' || report.success !== true || !counts ||
      counts.failed !== 0 || counts.cancelled !== 0 || !(counts.passed > 0) || !(report.durationMs >= 0) ||
      !['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo'].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0)) {
    throw new Error('Missing or unsuccessful Node test results.');
  }
  return { ...report, sha256: await sha256(path) };
}

if (import.meta.main) {
  if (process.argv[2] === '--test-report') console.log(JSON.stringify(await testEvidence(process.argv[3])));
  else await fs.writeFile(process.argv[2], JSON.stringify(await sourceEvidence()), { flag: 'wx' });
}
