// How the Climate application and its Home shortcut name the state of an air conditioner. The colour of
// each name stands in presentation.css, under data-climate.

/** By the number that the device gives to its working mode. */
export const climateModes = ['auto', 'cool', 'dry', 'fan', 'heat'] as const;
export type ClimateTone = (typeof climateModes)[number] | 'off' | 'offline' | 'unknown';

/** `active` is undefined while the device does not say whether it works. */
export function climateTone(online: boolean, active: boolean | undefined, mode: unknown): ClimateTone {
  if (!online) return 'offline';
  if (active === undefined) return 'unknown';
  if (!active) return 'off';
  return (typeof mode === 'number' ? climateModes[mode] : undefined) ?? 'auto';
}
