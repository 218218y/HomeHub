import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeRegistry } from '../../platform/runtime-contract.mts';
import { hasCode } from '../error-code.mts';
import type { Unchecked } from '../../platform/unchecked.mts';

export const root = realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
export const registryPath = join(root, 'config/apps.json');
export const readJson = (path: string): Unchecked => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
export const descriptorPath = join(root, 'scripts/dev/workspaces.json');
/** Where the pages of one application are, and the ports its development servers use. */
type Descriptor = { web: string; port: number; backendPort?: number };
const descriptors: Record<string, Descriptor> = readJson(descriptorPath);
export const defaults = readJson(registryPath);
export const registry = runtimeRegistry(defaults, {});
export const workspaceKey = createHash('sha256')
  .update(process.platform === 'win32' ? root.toLowerCase() : root)
  .digest('hex')
  .slice(0, 32);

export function productionPorts(env = process.env) {
  if (!env.LOCALAPPDATA && !env.HOMEHUB_DATA) return registry.ports;
  const install = resolve(env.HOMEHUB_INSTALL || join(env.LOCALAPPDATA ?? root, 'Programs', 'HomeHub'));
  const data = resolve(env.HOMEHUB_DATA || join(env.LOCALAPPDATA ?? root, 'HomeHub'));
  function optional(path: string, fallback: unknown, read: (path: string) => Unchecked = readJson): Unchecked {
    try {
      return read(path);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      return fallback;
    }
  }
  const generation = optional(join(install, 'platform.active'), null, path => readFileSync(path, 'utf8').trim());
  if (generation !== null && !/^[a-f0-9]{32}$/.test(generation)) throw new Error('Invalid installed Platform pointer.');
  const manifest =
    env.HOMEHUB_REGISTRY || join(install, generation ? join('runtime', generation) : 'platform', 'apps.json');
  const installed = generation || env.HOMEHUB_REGISTRY ? readJson(manifest) : optional(manifest, defaults);
  return runtimeRegistry(installed, optional(join(data, 'homehub.json'), {})).ports;
}

const relativePath = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(value) && !isAbsolute(value);
export type DevComponent = Readonly<{
  id: string;
  source: string;
  port: number;
  backendPort: number | undefined;
  page: string;
  label: string;
  origin: string;
}>;
export type DevComponents = Readonly<Record<string, DevComponent>>;
type DescribeOptions = { offset?: number; installedPorts?: Record<string, number>; web?: Record<string, Descriptor> };
export function describeComponents(
  manifest: unknown = defaults,
  { offset = 0, installedPorts = registry.ports, web = descriptors }: DescribeOptions = {},
): DevComponents {
  const source = runtimeRegistry(manifest, {});
  if (Object.keys(web).length !== Object.keys(source.apps).length)
    throw new Error('DEV descriptors must match the runtime registry.');
  const reserved = new Set([...Object.values(source.ports), ...Object.values(installedPorts), 40945]);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('DEV port offset must be a nonnegative integer.');
  return Object.freeze(
    Object.fromEntries(
      Object.entries(source.apps).map(([id, app]) => {
        const descriptor = Object.hasOwn(web, id) ? web[id] : undefined;
        if (!descriptor || !relativePath(descriptor.web) || !Number.isInteger(descriptor.port)) {
          throw new Error(`Invalid DEV descriptor for ${id}.`);
        }
        const { web: frontend, port: defaultPort, backendPort: internal } = descriptor;
        const port = defaultPort + offset;
        const backendPort = internal === undefined ? undefined : internal + offset;
        for (const assigned of [port, backendPort].filter(value => value !== undefined)) {
          if (!Number.isInteger(assigned) || assigned < 1024 || assigned > 65535 || reserved.has(assigned)) {
            throw new Error(
              `DEV port ${assigned} for ${id} overlaps a reserved port or is out of range. Specify --port-offset.`,
            );
          }
          reserved.add(assigned);
        }
        return [
          id,
          Object.freeze({
            id,
            source: join(root, frontend),
            port,
            backendPort,
            page: app.page,
            label: app.label,
            origin: `http://127.0.0.1:${port}`,
          }),
        ];
      }),
    ),
  );
}

export const components = describeComponents();
/** The component of this name. An unknown name is a mistake of the caller. */
export function componentOf(map: DevComponents, id: string) {
  const component = map[id];
  if (!component) throw new Error('Unknown DEV component: ' + id);
  return component;
}
export function selectComponents(args: string[]) {
  const ids = args.flatMap(arg => arg.split(',')).map(id => id.toLowerCase());
  if (ids.some(id => id !== 'all' && !Object.hasOwn(components, id)))
    throw new Error(`Unknown component. Use: all, ${Object.keys(components).join(', ')}`);
  return ids.length === 0 || ids.includes('all') ? Object.keys(components) : [...new Set(['hub', ...ids])];
}

export type DevMode = 'mock' | 'sandbox';
export function parseStartArgs(args: string[]) {
  const ids: string[] = [];
  let offset = 0;
  let mode: string | undefined = 'mock';
  let noBrowser = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--no-browser') noBrowser = true;
    else if (arg === '--mode') mode = args[++i];
    else if (arg === '--port-offset') {
      const value = args[++i];
      if (value === undefined || !/^\d+$/.test(value))
        throw new Error('Specify a nonnegative integer after --port-offset.');
      offset = Number(value);
    } else ids.push(arg);
  }
  const selected = selectComponents(ids);
  if (mode !== 'mock' && mode !== 'sandbox') throw new Error('Available DEV modes: mock and Lighting sandbox.');
  if (mode === 'sandbox' && (selected.length !== 2 || selected[1] !== 'lighting')) {
    throw new Error('Sandbox currently supports Lighting. Use Dev.cmd lighting --mode sandbox.');
  }
  const chosen: DevMode = mode;
  return { selected, offset, mode: chosen, noBrowser };
}
