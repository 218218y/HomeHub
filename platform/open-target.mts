import { promises as fs } from 'node:fs';
import { optional, write } from './paths.mjs';
import { rejected } from './operation-coordinator.mts';
import type { GatewayConfiguration } from './gateway-listeners.mts';

// The shortcut checks the site over HTTPS and falls back to the local Hub if it cannot
// reach it. Gateway configuration belongs to the server and is independent of this choice.
// An explicit pin overrides the automatic choice on this computer.

export const defaultCloudOrigin = 'https://home.bargig-furniture.com';

export const openPins = ['auto', 'local', 'site'] as const;
export type OpenPin = (typeof openPins)[number];
export type OpenReason = 'sitePreferred' | 'pinnedLocal' | 'pinnedSite';
export interface OpenTarget {
  readonly pin: OpenPin;
  readonly target: 'site' | 'local';
  /** The address to open: `site` or `local`, exactly. */
  readonly url: string;
  /** This computer's HomeHub, the fallback when the site does not answer. */
  readonly local: string;
  /** The configured cloud site or the project default. */
  readonly site: string | null;
  /** Whether the launcher must see the site answer over HTTPS before it opens it. */
  readonly check: boolean;
  readonly reason: OpenReason;
}

export const usage = 'Use open-target local, site or auto.';
const isPin = (value: unknown): value is OpenPin => openPins.some(pin => pin === value);

/**
 * Every listener that frames a site frames the same origin. Without gateway settings,
 * use the project default so a new installation can still open the site.
 */
export function chooseOpenTarget(pin: OpenPin, local: string, gateways: GatewayConfiguration): OpenTarget {
  let origin: string | undefined;
  for (const entry of gateways.listeners.values()) origin ??= entry.settings?.cloudOrigin;
  const site = (origin ?? defaultCloudOrigin) + '/';
  const report = (target: 'site' | 'local', reason: OpenReason, check = false): OpenTarget => ({
    pin,
    target,
    url: target === 'site' ? site : local,
    local,
    site,
    check,
    reason,
  });
  if (pin === 'local') return report('local', 'pinnedLocal');
  if (pin === 'site') return report('site', 'pinnedSite');
  return report('site', 'sitePreferred', true);
}

/** The pin of this computer. A missing, unreadable or unknown pin is the default, auto. */
export async function readOpenPin(file: string): Promise<OpenPin> {
  try {
    const value: unknown = await optional(file, null);
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length !== 1 ||
      !('pin' in value)
    )
      return 'auto';
    return isPin(value.pin) ? value.pin : 'auto';
  } catch {
    return 'auto';
  }
}

/** auto is the default, so choosing it removes the pin. */
export async function saveOpenPin(file: string, value: string): Promise<OpenPin> {
  if (!isPin(value)) throw rejected(usage);
  if (value === 'auto') await fs.rm(file, { force: true });
  else await write(file, { pin: value });
  return value;
}
