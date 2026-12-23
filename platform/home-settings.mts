import { existsSync, readFileSync } from 'node:fs';
import { httpsOrigin } from './cloud-origin.mjs';
import { projectOrigin } from './cluster/project-transport.mts';

export interface HomeSettings {
  /** The site that a computer opens when its gateway names no other. */
  readonly site: string;
  /** The cloud project of this home. Dreame runs across computers are allowed on it alone. */
  readonly cloudProject: string;
}

export function parseHomeSettings(input: unknown): HomeSettings {
  if (typeof input !== 'object' || input === null) throw new Error('Invalid home settings');
  const { format, site, cloudProject, ...unknown } = input as Record<string, unknown>;
  if (format !== 1 || Object.keys(unknown).length) throw new Error('Unknown home settings format');
  return { site: httpsOrigin(site).origin, cloudProject: projectOrigin(cloudProject) };
}

// The build puts config/home.json beside this module; a source checkout reads it where it is.
const packaged = new URL('home.json', import.meta.url);
const file = existsSync(packaged) ? packaged : new URL('../config/home.json', import.meta.url);

/** What belongs to this home and not to the program. */
export const homeSettings = parseHomeSettings(JSON.parse(readFileSync(file, 'utf8')));
