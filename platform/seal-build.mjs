import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { seal } from './integrity.mjs';

const [id, version, buildId, target] = process.argv.slice(2);
const registry = JSON.parse(await readFile(new URL('../config/apps.json', import.meta.url), 'utf8'));
const dataSchema = registry.apps[id]?.dataSchema;
if (id !== 'platform' && (!Number.isSafeInteger(dataSchema) || dataSchema < 1)) throw new Error('Missing component data schema');
const git = (...args) => execFileSync('git', args, { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();
await seal(target, {
  id, version, buildId, apiVersion: 1, builtAt: new Date().toISOString(), testsPassed: true,
  commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
  ...(id === 'platform' && { platformActivation: 1, encryptedBackups: 1 }),
  ...(id !== 'platform' && { offlinePreflight: 1, gracefulStop: 1, dataSchema }),
  ...(['camera','dreame','climate','lighting','switcher'].includes(id) && { gatewayPath: 1 }),
});
