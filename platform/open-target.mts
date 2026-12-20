import { promises as fs } from 'node:fs';
import { optional, write } from './paths.mjs';
import { rejected } from './operation-coordinator.mts';
import type { GatewayConfiguration } from './gateway-listeners.mts';

// What the desktop shortcut and Start.cmd open. The cloud site shows the same HomeHub
// through this computer's own gateway, so on its own the shortcut chooses the site only
// when gateways.json has the "local" listener in this-pc mode, with the site configured,
// and that listener is listening now. The launcher then checks over HTTPS that the site
// answers before it opens it, and opens the local address otherwise. A pin overrides the
// choice on this computer: "local" never opens the site, "site" opens it without the checks.

export const openPins = ['auto', 'local', 'site'] as const;
export type OpenPin = typeof openPins[number];
export type OpenReason = 'thisPcGateway' | 'pinnedLocal' | 'pinnedSite' | 'noSite' | 'noThisPcGateway' | 'gatewayDown';
export interface OpenTarget {
  readonly pin: OpenPin;
  readonly target: 'site' | 'local';
  /** The address to open: `site` or `local`, exactly. */
  readonly url: string;
  /** This computer's HomeHub, the fallback when the site does not answer. */
  readonly local: string;
  /** The cloud site configured on this computer's gateway, when there is one. */
  readonly site: string | null;
  /** Whether the launcher must see the site answer over HTTPS before it opens it. */
  readonly check: boolean;
  readonly reason: OpenReason;
}

export const usage = 'Use open-target local, site or auto.';
const isPin = (value: unknown): value is OpenPin => openPins.some(pin => pin === value);

/**
 * `gateways` is gateways.json (or lan.json) as Platform reads it; `listening` names the
 * listeners whose socket is open now. Every listener that frames a site frames the same
 * one, since gateways.json refuses two different sites.
 */
export function chooseOpenTarget(pin: OpenPin, local: string, gateways: GatewayConfiguration, listening: ReadonlySet<string>): OpenTarget {
  let origin: string | undefined;
  for (const entry of gateways.listeners.values()) origin ??= entry.settings?.cloudOrigin;
  const site = origin === undefined ? null : origin + '/';
  const own = gateways.listeners.get('local')?.settings;
  const report = (target: 'site' | 'local', reason: OpenReason, check = false): OpenTarget =>
    ({ pin, target, url: target === 'site' && site !== null ? site : local, local, site, check, reason });
  if (pin === 'local') return report('local', 'pinnedLocal');
  if (site === null) return report('local', 'noSite');
  if (pin === 'site') return report('site', 'pinnedSite');
  if (own?.scope !== 'this-pc' || own.cloudOrigin === undefined) return report('local', 'noThisPcGateway');
  return listening.has('local') ? report('site', 'thisPcGateway', true) : report('local', 'gatewayDown');
}

/** The pin of this computer. A missing, unreadable or unknown pin is the default, auto. */
export async function readOpenPin(file: string): Promise<OpenPin> {
  try {
    const value: unknown = await optional(file, null);
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 || !('pin' in value)) return 'auto';
    return isPin(value.pin) ? value.pin : 'auto';
  } catch { return 'auto'; }
}

/** auto is the default, so choosing it removes the pin. */
export async function saveOpenPin(file: string, value: string): Promise<OpenPin> {
  if (!isPin(value)) throw rejected(usage);
  if (value === 'auto') await fs.rm(file, { force: true });
  else await write(file, { pin: value });
  return value;
}
