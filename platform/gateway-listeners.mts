import type { Server } from 'node:https';
import { join } from 'node:path';
import { exists, optional } from './paths.mjs';
import { gatewayHost } from './gateway-host.mjs';
import type { HostTls } from './gateway-host.mjs';
import { gatewayFailure, gatewayPath, gatewaySettings, listenerIdPattern } from './gateway-network.mts';
import type { GatewayNetworkSettings, GatewayPath } from './gateway-network.mts';

// gateways.json (format 2) names up to four HTTPS listeners of one Platform process,
// for example "local" on 127.0.0.1 and "remote" on the Tailscale address. Each has its
// own lifecycle, certificate, status and session binding; the accounts are shared.
// Without gateways.json, lan.json is the single legacy listener. lan.json is never
// rewritten here, so an older Platform still finds its own configuration after a rollback.

export const maxListeners = 4;
export interface ListenerEntry {
  readonly id: string;
  readonly requested: boolean;
  readonly settings: GatewayNetworkSettings | null;
  readonly error: Error | null;
}
export interface GatewayConfiguration {
  readonly source: 'gateways.json' | 'lan.json' | null;
  readonly legacyConfigIgnored: boolean;
  readonly listeners: ReadonlyMap<string, ListenerEntry>;
}
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const noGateway: GatewayConfiguration = Object.freeze({
  source: null,
  legacyConfigIgnored: false,
  listeners: new Map(),
});

/** The listener name a legacy lan.json takes on: its scope decides, as it does for the cloud site's path. */
export function legacyListenerId(value: unknown) {
  return plain(value) && value.scope === 'tailnet' ? 'remote' : 'local';
}

/** Two listeners must not claim one socket, one hostname (one cookie host), or two different framing sites. */
function conflicts(a: GatewayNetworkSettings, b: GatewayNetworkSettings) {
  return (
    (a.address === b.address && a.port === b.port) ||
    a.hostname === b.hostname ||
    (a.cloudOrigin !== undefined && b.cloudOrigin !== undefined && a.cloudOrigin !== b.cloudOrigin)
  );
}

function entries(values: Record<string, unknown>, reserved: readonly number[]) {
  const parsed = Object.entries(values).map(([id, value]) => {
    try {
      return { id, value, settings: gatewaySettings(value, reserved, id), error: null };
    } catch (error) {
      return {
        id,
        value,
        settings: null,
        error: gatewayFailure(error instanceof Error ? error.message : 'Invalid gateway listener', 'configInvalid'),
      };
    }
  });
  // A conflict is ambiguous by nature, so every listener involved refuses to open.
  // The configuration tools never write one; only a manual edit can.
  const conflicting = new Set(
    parsed
      .filter(
        ({ settings: a }, index) =>
          a && parsed.some(({ settings: b }, other) => other !== index && b && conflicts(a, b)),
      )
      .map(entry => entry.id),
  );
  return new Map<string, ListenerEntry>(
    parsed.map(({ id, value, settings, error }) => [
      id,
      Object.freeze({
        id,
        requested: plain(value) && value.enabled === true,
        settings: conflicting.has(id) ? null : settings,
        error: conflicting.has(id)
          ? gatewayFailure('Gateway listener conflicts with another listener', 'conflict')
          : error,
      }),
    ]),
  );
}

/**
 * Parse the configuration. `gateways` is gateways.json, `undefined` when it does not exist; `lan` is
 * lan.json, read only without gateways.json; `legacyPresent` says that an unread lan.json exists.
 * A malformed gateways.json invalidates every listener; one invalid listener does not affect the others.
 */
export function gatewayConfiguration(
  files: { gateways?: unknown; lan?: unknown; legacyPresent?: boolean },
  reserved: readonly number[] = [],
): GatewayConfiguration {
  if (files.gateways === undefined) {
    if (files.lan === undefined || files.lan === null) return noGateway;
    return Object.freeze({
      source: 'lan.json',
      legacyConfigIgnored: false,
      listeners: entries({ [legacyListenerId(files.lan)]: files.lan }, reserved),
    });
  }
  const file = files.gateways;
  if (
    !plain(file) ||
    Object.keys(file).some(key => key !== 'format' && key !== 'listeners') ||
    file.format !== 2 ||
    !plain(file.listeners) ||
    Object.keys(file.listeners).length > maxListeners ||
    Object.keys(file.listeners).some(id => !listenerIdPattern.test(id))
  ) {
    throw gatewayFailure('Invalid gateways.json: expected format 2 with up to four named listeners', 'configInvalid');
  }
  return Object.freeze({
    source: 'gateways.json',
    legacyConfigIgnored: files.legacyPresent === true,
    listeners: entries(file.listeners, reserved),
  });
}

/** The same reading for Platform and the configuration tools: gateways.json decides when it exists. */
export async function readGatewayConfiguration(directory: string, reserved: readonly number[] = []) {
  const gateways: unknown = await optional(join(directory, 'gateways.json'), undefined);
  if (gateways !== undefined)
    return gatewayConfiguration({ gateways, legacyPresent: await exists(join(directory, 'lan.json')) }, reserved);
  return gatewayConfiguration({ lan: await optional(join(directory, 'lan.json'), undefined) }, reserved);
}

type Settings = GatewayNetworkSettings;
export interface ListenerServices {
  /** Read and parse the configuration; throws when it cannot be read at all. */
  load(): Promise<GatewayConfiguration>;
  /** Per listener, before it opens or stays open: for example that its adapter still carries its address. */
  verify(settings: Settings): void;
  loadTls(settings: Settings): Promise<HostTls>;
  listen(settings: Settings, options: HostTls['options']): Promise<Server>;
  revoke(settings: Settings): void;
  restrict(settings: Settings): unknown;
  report(id: string, event: string): void;
}

const idle = {
  enabled: false,
  listening: false,
  error: null,
  reason: null,
  nextAttemptAt: null,
  certificateSource: null,
  certificateExpiresAt: null,
  certificateExpiresSoon: false,
};

export function gatewayListeners(services: ListenerServices, discoveryInterval = 30000) {
  const hosts = new Map<string, ReturnType<typeof gatewayHost<Settings>>>();
  let snapshot: Promise<GatewayConfiguration> | undefined;
  let configuration: GatewayConfiguration = noGateway;
  let configError: string | null = null;
  let nextDiscovery = 0;
  let ticking = false;
  let stopped = false;

  // One read per tick, shared by every listener that is due in it.
  function read() {
    snapshot ??= services.load().then(
      value => {
        configuration = value;
        configError = null;
        return value;
      },
      (error: unknown) => {
        configError =
          error instanceof Error && 'reason' in error && error.reason === 'accountsUnavailable'
            ? 'accountsUnavailable'
            : 'configInvalid';
        throw error;
      },
    );
    return snapshot;
  }
  function create(id: string) {
    return gatewayHost<Settings>(
      async requested => {
        const entry = (await read()).listeners.get(id);
        requested(entry?.requested === true);
        if (!entry) return null;
        if (entry.error) throw entry.error;
        if (entry.settings) services.verify(entry.settings);
        return entry.settings;
      },
      settings => services.loadTls(settings),
      (settings, options) => services.listen(settings, options),
      settings => services.revoke(settings),
      event => services.report(id, event),
      settings => services.restrict(settings),
    );
  }

  async function tick(now = Date.now()) {
    if (stopped || ticking) return;
    ticking = true;
    snapshot = undefined;
    try {
      if (now >= nextDiscovery) {
        nextDiscovery = now + discoveryInterval;
        // A listener removed from the file closes; a new one starts. A file that cannot
        // be read leaves the listeners in place: each closes when it next reloads.
        const found = await read().catch(() => null);
        if (found && !stopped) {
          for (const [id, host] of hosts)
            if (!found.listeners.has(id)) {
              host.shutdown();
              hosts.delete(id);
            }
          for (const id of found.listeners.keys()) if (!hosts.has(id)) hosts.set(id, create(id));
        }
      }
      if (!stopped) await Promise.all([...hosts.values()].map(host => host.tick(now)));
    } finally {
      snapshot = undefined;
      ticking = false;
    }
  }

  function status() {
    const listeners = [...hosts].map(([id, host]) => {
      const current = host.status();
      // A listener that could not open yet (no adapter, no certificate) still names its path when its settings parse.
      const scope = 'scope' in current ? current.scope : configuration.listeners.get(id)?.settings?.scope;
      return { id, ...current, ...(scope !== undefined && { path: gatewayPath(scope) as GatewayPath }) };
    });
    // Top-level fields keep the single-listener shape for existing scripts: they describe
    // "local" (or the only listener); enabled and listening summarize every listener.
    const primary =
      listeners.find(listener => listener.id === 'local') ?? (listeners.length === 1 ? listeners[0] : undefined);
    const { id: _, ...top } = primary ?? { id: '', ...idle };
    return {
      ...top,
      ...(!primary && configError && { error: 'lanStartupFailed' }),
      enabled: listeners.some(listener => listener.enabled),
      listening: listeners.some(listener => listener.listening),
      configuration: configuration.source,
      configError,
      legacyConfigIgnored: configuration.legacyConfigIgnored,
      listeners,
    };
  }

  function shutdown() {
    stopped = true;
    for (const host of hosts.values()) host.shutdown();
    hosts.clear();
  }
  return { tick, status, shutdown };
}
