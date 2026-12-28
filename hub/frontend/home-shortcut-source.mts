import { shortcutApps } from '../../shared/ui/home-shortcuts.js';
import type { ShortcutEntry } from './home-shortcut-order.mts';

export type ShortcutPorts = Readonly<Record<string, number>>;
export type ShortcutStatus = { id: string; port: number; status: string; available?: boolean };
const validPort = (port: number) => Number.isInteger(port) && port >= 1024 && port <= 65535;
export function parseShortcutPorts(raw: string): ShortcutPorts {
  const ports: Record<string, number> = {};
  for (const entry of raw.split(',')) {
    const match = /^([a-z]+):(\d{4,5})$/.exec(entry);
    const id = match?.[1];
    const port = Number(match?.[2]);
    if (id && shortcutApps.includes(id) && validPort(port) && String(port) === match?.[2]) ports[id] = port;
  }
  return ports;
}
export function gatewayShortcutPorts(rows: readonly { id: string }[], port: number): ShortcutPorts {
  return validPort(port)
    ? Object.fromEntries(rows.filter(row => shortcutApps.includes(row.id)).map(row => [row.id, port]))
    : {};
}
/**
 * Whether the card may show its device, by the last known state of its service. A state that could not be read again
 * leaves the card in place: the card reads its device by itself, and only that reading permits a command.
 */
export function shortcutAvailable(item: ShortcutEntry, status: ShortcutStatus | undefined, gateway: boolean): boolean {
  return (
    !!status &&
    status.id === item.app &&
    status.port === item.port &&
    (status.status === 'ready' || status.status === 'degraded') &&
    (!gateway || status.available === true)
  );
}
export function scopedShortcuts(items: readonly ShortcutEntry[], ports: ShortcutPorts): ShortcutEntry[] {
  return items.filter(item => Object.hasOwn(ports, item.app) && ports[item.app] === item.port);
}

export function sameShortcutPorts(a: ShortcutPorts, b: ShortcutPorts): boolean {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([id, port]) => Object.hasOwn(b, id) && b[id] === port)
  );
}
