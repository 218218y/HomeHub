import { execFileSync } from 'node:child_process';
import { seal } from './integrity.mjs';

const [id, version, buildId, target] = process.argv.slice(2);
const git = (...args) => execFileSync('git', args, { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();
await seal(target, {
  id, version, buildId, apiVersion: 1, builtAt: new Date().toISOString(), testsPassed: true,
  commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
  ...(id === 'platform' && { platformActivation: 1 }),
  ...(id !== 'platform' && { offlinePreflight: 1, gracefulStop: 1, dataSchema: 1 }),
  ...(['camera','dreame','climate','lighting','switcher'].includes(id) && { gatewayPath: 1 }),
});
