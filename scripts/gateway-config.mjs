import { readFile, lstat, copyFile, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { gatewaySettings, gatewayTls } from '../platform/gateway-access.mjs';
import { verifyGatewayInterface } from '../platform/gateway-network.mts';
import { runtimeRegistry } from '../platform/runtime-contract.mts';
import { writeAtomicJson } from '../shared/node/atomic-json.mjs';

/** One preflight and persistence path for the two configuration tools. */
export async function saveGatewayConfiguration({ directory, value, interfaces = networkInterfaces() }) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Install HomeHub and use its existing data directory');
  const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const defaults = await readJson(new URL('../config/apps.json', import.meta.url));
  const overrides = await readJson(join(directory, 'homehub.json')).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const registry = runtimeRegistry(defaults, overrides);
  const settings = gatewaySettings(value, Object.values(registry.ports));
  if (!settings) throw new Error('Configuration tool requires an enabled gateway');
  if (settings.scope === 'tailnet') verifyGatewayInterface(settings, interfaces);
  else {
    if (!settings.accepts(settings.address)) throw new Error('The gateway address must belong to the permitted subnet');
    if (settings.scope !== 'this-pc' && !Object.values(interfaces).flat().some(info => info?.address === settings.address && !info.internal)) {
      throw new Error('The IPv4 address is not assigned to this computer');
    }
  }
  const tls = await gatewayTls(directory, settings.hostname, settings.tlsSource);
  const path = join(directory, 'lan.json');
  let backup;
  const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (existing) {
    if (!existing.isFile()) throw new Error('Unsafe existing lan.json');
    const current = await readJson(path);
    if (JSON.stringify(current) === JSON.stringify(value)) return { path, origin: settings.origin, expiresAt: tls.expiresAt };
    backup = join(directory, 'lan-before-' + (settings.scope === 'tailnet' ? 'tailnet' : 'cloud') + '-' + randomUUID() + '.json');
    await copyFile(path, backup, constants.COPYFILE_EXCL);
  }
  await writeAtomicJson(path, value, 2, '\n');
  return { path, backup, origin: settings.origin, expiresAt: tls.expiresAt };
}
