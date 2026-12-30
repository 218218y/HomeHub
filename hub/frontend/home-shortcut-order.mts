// Presentation only, scoped to the Hub origin. Selection remains owned by each app.
import { shortcutApps, shortcutLimit, validShortcutId } from '../../shared/ui/home-shortcuts.js';

export type ShortcutEntry = { app: string; port: number; id: string };

export const orderStorageKey = 'homehub.shortcut-order.v1';
const maxEntries = shortcutApps.length * shortcutLimit;
export const shortcutKey = (item: ShortcutEntry) => `${item.app}:${item.port}:${item.id}`;

function validKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const [, app = '', port, id] = /^([^:]+):(\d{4,5}):(.+)$/.exec(value) ?? [];
  return (
    shortcutApps.includes(app) &&
    Number(port) >= 1024 &&
    Number(port) <= 65535 &&
    String(Number(port)) === port &&
    validShortcutId(id)
  );
}

export function parseShortcutOrder(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length > maxEntries * 130) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length > maxEntries || !value.every(validKey)) return [];
    return [...new Set(value)];
  } catch {
    return [];
  }
}

// A saved order is a preference, never a source of device selection. Newly
// selected devices append; deleted devices cannot be resurrected by storage.
export function orderShortcuts<Entry extends ShortcutEntry>(items: readonly Entry[], order: readonly string[]) {
  const remaining = new Map(items.map(item => [shortcutKey(item), item]));
  const result: Entry[] = [];
  for (const key of order) {
    const item = remaining.get(key);
    if (item) {
      result.push(item);
      remaining.delete(key);
    }
  }
  return [...result, ...remaining.values()];
}

export function completeOrder(items: readonly ShortcutEntry[], order: readonly string[]) {
  const keys = new Set(items.map(shortcutKey));
  return order.length === keys.size && new Set(order).size === keys.size && order.every(key => keys.has(key));
}

export function moveShortcut(order: string[], key: string, offset: number) {
  const from = order.indexOf(key);
  const to = from + offset;
  if (from < 0 || ![-1, 1].includes(offset) || to < 0 || to >= order.length) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

export function readShortcutOrder(storage: Storage) {
  try {
    return parseShortcutOrder(storage.getItem(orderStorageKey));
  } catch {
    return undefined;
  }
}

export function writeShortcutOrder(storage: Storage, order: readonly string[]) {
  if (order.length > maxEntries || !order.every(validKey) || new Set(order).size !== order.length) return false;
  try {
    const value = JSON.stringify(order);
    storage.setItem(orderStorageKey, value);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
      window.dispatchEvent(new Event('homehub:preferences-changed'));
    return storage.getItem(orderStorageKey) === value;
  } catch {
    return false;
  }
}

// Eight-pixel tracks, with at least twelve pixels of separation between cards.
export function shortcutRows(height: number) {
  return Math.max(1, Math.ceil((height + 12) / 8));
}
