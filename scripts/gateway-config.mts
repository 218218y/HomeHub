import { readFile, lstat, copyFile, constants } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { randomUUID } from 'node:crypto';
import { gatewayTls } from '../platform/gateway-access.mts';
import { gatewaySettings, listenerIdPattern, verifyGatewayInterface } from '../platform/gateway-network.mts';
import { gatewayConfiguration, maxListeners } from '../platform/gateway-listeners.mts';
import { loadFailureReason } from '../platform/gateway-host.mts';
import { runtimeRegistry } from '../platform/runtime-contract.mts';
import { writeAtomicJson } from '../shared/node/atomic-json.mts';
import type { Unchecked } from '../platform/unchecked.mts';
import { hasCode } from './error-code.mts';

/** One listener as gateways.json holds it. gatewaySettings checks it before anything uses it. */
export type Listener = Record<string, Unchecked>;
export type Listeners = Record<string, Listener>;
type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

// The one persistence path of the configuration tools. They write gateways.json and change
// one named listener at a time.

/** The data directory of the HomeHub that these tools configure. */
export function dataDirectory() {
  if (process.env.HOMEHUB_DATA) return resolve(process.env.HOMEHUB_DATA);
  if (!process.env.LOCALAPPDATA) throw new Error('Set HOMEHUB_DATA to the data directory of HomeHub');
  return resolve(process.env.LOCALAPPDATA, 'HomeHub');
}

const readJson = async (path: string | URL): Promise<Unchecked> =>
  JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
async function optionalJson(path: string): Promise<Unchecked> {
  const info = await lstat(path).catch(error => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error('Unsafe existing ' + basename(path));
  return readJson(path);
}

export async function reservedPorts(directory: string) {
  const defaults = await readJson(new URL('../config/apps.json', import.meta.url));
  const overrides = await readJson(join(directory, 'homehub.json')).catch(error => {
    if (hasCode(error, 'ENOENT')) return {};
    throw error;
  });
  return Object.values(runtimeRegistry(defaults, overrides).ports);
}

/** The listeners as gateways.json holds them, or `undefined` without that file. */
export async function currentListeners(directory: string): Promise<Listeners | undefined> {
  const file = await optionalJson(join(directory, 'gateways.json'));
  if (file === undefined) return undefined;
  gatewayConfiguration(file); // Refuse to build on a malformed file.
  return { ...file.listeners };
}

/** The listener's own preflight: its address on this computer, and a certificate that is valid now. */
async function preflight(directory: string, id: string, value: Listener, reserved: number[], interfaces: Interfaces) {
  const settings = gatewaySettings(value, reserved, id);
  if (!settings) throw new Error('Configuration tool requires an enabled gateway');
  if (settings.scope === 'tailnet') verifyGatewayInterface(settings, interfaces);
  else {
    if (!settings.accepts(settings.address)) throw new Error('The gateway address must belong to the permitted subnet');
    if (
      settings.scope !== 'this-pc' &&
      !Object.values(interfaces)
        .flat()
        .some(info => info?.address === settings.address && !info.internal)
    ) {
      throw new Error('The IPv4 address is not assigned to this computer');
    }
  }
  return { settings, tls: await gatewayTls(directory, settings.hostname, settings.tlsSource) };
}

/** Every listener must be valid and free of conflicts before the file is written. */
function validateAll(listeners: Listeners, reserved: number[]) {
  const invalid = [...gatewayConfiguration({ format: 2, listeners }, reserved).listeners.values()].filter(
    entry => entry.error,
  );
  if (invalid.length) {
    throw new Error(
      'gateways.json would not be valid (' +
        invalid.map(entry => entry.id + ': ' + loadFailureReason(entry.error)).join(', ') +
        '). Nothing changed.',
    );
  }
}

type SavedListener = {
  path: string;
  id: string;
  origin: string;
  expiresAt: string;
  backup?: string;
};
/** Replace one listener and keep the others. A backup of the previous gateways.json is kept. */
type SaveOptions = { directory: string; id: string; value: Listener; interfaces?: Interfaces };
export async function saveGatewayListener({ directory, id, value, interfaces = networkInterfaces() }: SaveOptions) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Install HomeHub and use its existing data directory');
  if (!listenerIdPattern.test(id)) throw new Error('Invalid gateway listener name');
  const reserved = await reservedPorts(directory);
  const { settings, tls } = await preflight(directory, id, value, reserved, interfaces);
  const current = await currentListeners(directory);
  const listeners = { ...current, [id]: value };
  if (Object.keys(listeners).length > maxListeners)
    throw new Error('At most ' + maxListeners + ' gateway listeners are supported');
  validateAll(listeners, reserved);
  const path = join(directory, 'gateways.json');
  const result: SavedListener = {
    path,
    id,
    origin: settings.origin,
    expiresAt: tls.expiresAt,
  };
  let backup;
  if (current) {
    if (JSON.stringify(current[id]) === JSON.stringify(value)) return result;
    backup = join(directory, 'gateways-before-' + id + '-' + randomUUID() + '.json');
    await copyFile(path, backup, constants.COPYFILE_EXCL);
  }
  await writeAtomicJson(path, { format: 2, listeners }, 2, '\n');
  return { ...result, ...(backup && { backup }) };
}
