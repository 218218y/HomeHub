import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { seal } from './integrity.mjs';

const [id, version, buildId, target] = process.argv.slice(2);
const git = (...args) => execFileSync('git', args, { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();
await seal(target, {
  id, version, buildId, apiVersion: 1, builtAt: new Date().toISOString(),
  commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
});
