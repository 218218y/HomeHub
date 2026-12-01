import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
export const root = fileURLToPath(new URL('../../', import.meta.url));
export const registry = JSON.parse(readFileSync(join(root, 'config/apps.json'), 'utf8'));
const sources = { hub: 'hub/frontend', camera: 'apps/camera/web', dreame: 'apps/dreame/apps/web', climate: 'apps/climate/frontend', lighting: 'apps/lighting/web', switcher: 'apps/switcher/web', aircare: 'apps/aircare/web' };
export const components = Object.freeze(Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, {
  id, source: join(root, source), port: registry.ports[id] + 1000, page: registry.apps[id].page, label: registry.apps[id].label,
  origin: `http://127.0.0.1:${registry.ports[id] + 1000}`,
}])));
export function selectComponents(args) {
  const ids = args.flatMap(arg => arg.split(',')).map(id => id.toLowerCase());
  if (ids.some(id => id !== 'all' && !Object.hasOwn(components, id))) throw new Error(`Unknown component. Use: all, ${Object.keys(components).join(', ')}`);
  return ids.length === 0 || ids.includes('all') ? Object.keys(components) : [...new Set(['hub', ...ids])];
}
