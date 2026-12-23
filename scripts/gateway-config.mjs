import { readFile, readdir, lstat, copyFile, constants } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { gatewayTls } from '../platform/gateway-access.mjs';
import { gatewaySettings, listenerIdPattern, verifyGatewayInterface } from '../platform/gateway-network.mts';
import { gatewayConfiguration, legacyListenerId, maxListeners } from '../platform/gateway-listeners.mts';
import { runtimeRegistry } from '../platform/runtime-contract.mts';
import { writeAtomicJson } from '../shared/node/atomic-json.mjs';

// The one persistence path of the configuration tools. They write gateways.json and change
// one named listener at a time; lan.json is never modified, so an older Platform keeps
// its own configuration after a rollback.

const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
async function optionalJson(path) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error('Unsafe existing ' + basename(path));
  return readJson(path);
}

export async function reservedPorts(directory) {
  const defaults = await readJson(new URL('../config/apps.json', import.meta.url));
  const overrides = await readJson(join(directory, 'homehub.json')).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  return Object.values(runtimeRegistry(defaults, overrides).ports);
}

/**
 * The listeners as gateways.json holds them. Without that file, the listener lan.json
 * describes, under the name Platform reads it by; a disabled or unusable lan.json is not
 * taken over, as Platform does not use it either.
 */
export async function currentListeners(directory) {
  const file = await optionalJson(join(directory, 'gateways.json'));
  if (file !== undefined) {
    gatewayConfiguration({ gateways: file }); // Refuse to build on a malformed file.
    return { source: 'gateways.json', listeners: { ...file.listeners } };
  }
  const legacy = await optionalJson(join(directory, 'lan.json'));
  let usable;
  try {
    usable = gatewaySettings(legacy ?? null);
  } catch {
    usable = null;
  }
  return {
    source: legacy === undefined ? null : 'lan.json',
    listeners: usable ? { [legacyListenerId(legacy)]: legacy } : {},
  };
}

/** The listener's own preflight: its address on this computer, and a certificate that is valid now. */
async function preflight(directory, id, value, reserved, interfaces) {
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
function validateAll(listeners, reserved) {
  const invalid = [...gatewayConfiguration({ gateways: { format: 2, listeners } }, reserved).listeners.values()].filter(
    entry => entry.error,
  );
  if (invalid.length) {
    throw new Error(
      'gateways.json would not be valid (' +
        invalid.map(entry => entry.id + ': ' + (entry.error?.reason ?? 'invalid')).join(', ') +
        '). Nothing changed.',
    );
  }
}

/** Replace one listener and keep the others. A backup of the previous gateways.json is kept. */
export async function saveGatewayListener({ directory, id, value, interfaces = networkInterfaces() }) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Install HomeHub and use its existing data directory');
  if (!listenerIdPattern.test(id)) throw new Error('Invalid gateway listener name');
  const reserved = await reservedPorts(directory);
  const { settings, tls } = await preflight(directory, id, value, reserved, interfaces);
  const current = await currentListeners(directory);
  const listeners = { ...current.listeners, [id]: value };
  if (Object.keys(listeners).length > maxListeners)
    throw new Error('At most ' + maxListeners + ' gateway listeners are supported');
  validateAll(listeners, reserved);
  const path = join(directory, 'gateways.json');
  const result = {
    path,
    id,
    origin: settings.origin,
    expiresAt: tls.expiresAt,
    ...(current.source === 'lan.json' && { tookOver: Object.keys(current.listeners).filter(name => name !== id) }),
  };
  let backup;
  if (current.source === 'gateways.json') {
    if (JSON.stringify(current.listeners[id]) === JSON.stringify(value)) return result;
    backup = join(directory, 'gateways-before-' + id + '-' + randomUUID() + '.json');
    await copyFile(path, backup, constants.COPYFILE_EXCL);
  }
  await writeAtomicJson(path, { format: 2, listeners }, 2, '\n');
  return { ...result, ...(backup && { backup }) };
}

const backupName = /^lan-before-(?:tailnet|cloud)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

/**
 * Propose the first gateways.json from the single-listener history: the local listener from
 * lan.json or, when Tailscale had replaced it, from the newest backup the tools kept of it;
 * the remote listener from the newest tailnet configuration. The remote listener takes the
 * site's sibling name only when a valid ACME certificate for that name exists; otherwise it
 * keeps its Tailscale name and is opened directly, as before.
 * @param {{ directory: string, remote?: { hostname: string, port: number, cloudOrigin: string } | undefined }} options
 */
export async function planGatewayMigration({ directory, remote }) {
  if ((await optionalJson(join(directory, 'gateways.json'))) !== undefined)
    throw new Error(
      'gateways.json already exists; nothing to migrate. Change a listener with Setup-CloudLocal.bat or Setup-Tailnet.bat prepare.',
    );
  const reserved = await reservedPorts(directory);
  const candidate = async name => {
    try {
      const value = await readJson(join(directory, name));
      const settings = gatewaySettings(value, reserved);
      return settings ? { name, value, scope: settings.scope } : null;
    } catch {
      return null;
    }
  };
  const history = await Promise.all(
    (await readdir(directory))
      .filter(name => backupName.test(name))
      .map(async name => ({ name, modified: (await lstat(join(directory, name))).mtimeMs })),
  );
  const found = [
    await candidate('lan.json'),
    ...(await Promise.all(history.sort((a, b) => b.modified - a.modified).map(entry => candidate(entry.name)))),
  ].filter(entry => entry !== null);
  const local = found.find(entry => entry.scope !== 'tailnet');
  const tailnet = found.find(entry => entry.scope === 'tailnet');
  const listeners = {};
  const notes = [];
  if (local) {
    listeners.local = local.value;
    notes.push('local: ' + local.scope + ' listener from ' + local.name);
  }
  if (tailnet) {
    let value = tailnet.value;
    notes.push('remote: Tailscale listener from ' + tailnet.name + ' (address, adapter and allowed devices kept)');
    if (value.tlsSource !== 'acme') {
      const certificate = remote && (await gatewayTls(directory, remote.hostname, 'acme').catch(() => null));
      if (remote && certificate) {
        value = {
          ...value,
          hostname: remote.hostname,
          port: remote.port,
          tlsSource: 'acme',
          cloudOrigin: remote.cloudOrigin,
        };
        notes.push('remote: uses ' + remote.hostname + ' with its ACME certificate, so the cloud site can open it');
        if (remote.port !== tailnet.value.port)
          notes.push(
            'remote: the port changes to ' +
              remote.port +
              '; update the "HomeHub-Tailnet" firewall rule and the Tailscale grant',
          );
      } else {
        notes.push(
          'remote: keeps its Tailscale name (open it directly). ' +
            (remote
              ? 'No valid certificate for ' +
                remote.hostname +
                ' yet: run Prepare-CloudCertificate.bat -Gateway remote, then Setup-Tailnet.bat prepare --yes.'
              : 'The cloud configuration has no "remote" gateway.'),
        );
      }
    }
    listeners.remote = value;
  }
  if (!Object.keys(listeners).length)
    throw new Error(
      'No usable lan.json or kept backup was found; configure the listeners with Setup-CloudLocal.bat and Setup-Tailnet.bat prepare.',
    );
  validateAll(listeners, reserved);
  return { listeners, notes };
}

/** Write the proposed gateways.json after the same preflight every listener gets on its own. */
export async function applyGatewayMigration({ directory, listeners, interfaces = networkInterfaces() }) {
  const reserved = await reservedPorts(directory);
  validateAll(listeners, reserved);
  const results = [];
  for (const [id, value] of Object.entries(listeners)) {
    const { settings, tls } = await preflight(directory, id, value, reserved, interfaces);
    results.push({ id, origin: settings.origin, expiresAt: tls.expiresAt });
  }
  const path = join(directory, 'gateways.json');
  if ((await optionalJson(path)) !== undefined)
    throw new Error('gateways.json appeared during the migration; nothing changed.');
  await writeAtomicJson(path, { format: 2, listeners }, 2, '\n');
  return { path, listeners: results };
}
