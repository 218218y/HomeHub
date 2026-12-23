// Presentation only, scoped to the Hub origin. Selection remains owned by each app.
import { shortcutApps, shortcutLimit, validShortcutId } from '../../shared/ui/home-shortcuts.js';

export const orderStorageKey = 'homehub.shortcut-order.v1';
const maxEntries = shortcutApps.length * shortcutLimit;
export const shortcutKey = item => `${item.app}:${item.port}:${item.id}`;

function validKey(value) {
  if (typeof value !== 'string') return false;
  const match = /^([^:]+):(\d{4,5}):(.+)$/.exec(value);
  return (
    !!match &&
    shortcutApps.includes(match[1]) &&
    Number(match[2]) >= 1024 &&
    Number(match[2]) <= 65535 &&
    String(Number(match[2])) === match[2] &&
    validShortcutId(match[3])
  );
}

export function parseShortcutOrder(raw) {
  if (typeof raw !== 'string' || raw.length > maxEntries * 130) return [];
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value) || value.length > maxEntries || !value.every(validKey)) return [];
    return [...new Set(value)];
  } catch {
    return [];
  }
}

// A saved order is a preference, never a source of device selection. Newly
// selected devices append; deleted devices cannot be resurrected by storage.
export function orderShortcuts(items, order) {
  const remaining = new Map(items.map(item => [shortcutKey(item), item]));
  const result = [];
  for (const key of order) {
    if (remaining.has(key)) {
      result.push(remaining.get(key));
      remaining.delete(key);
    }
  }
  return [...result, ...remaining.values()];
}

export function completeOrder(items, order) {
  const keys = new Set(items.map(shortcutKey));
  return order.length === keys.size && new Set(order).size === keys.size && order.every(key => keys.has(key));
}

export function moveShortcut(order, key, offset) {
  const from = order.indexOf(key);
  const to = from + offset;
  if (from < 0 || ![-1, 1].includes(offset) || to < 0 || to >= order.length) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

export function readShortcutOrder(storage) {
  try {
    return parseShortcutOrder(storage.getItem(orderStorageKey));
  } catch {
    return undefined;
  }
}

export function writeShortcutOrder(storage, order) {
  if (order.length > maxEntries || !order.every(validKey) || new Set(order).size !== order.length) return false;
  try {
    const value = JSON.stringify(order);
    storage.setItem(orderStorageKey, value);
    return storage.getItem(orderStorageKey) === value;
  } catch {
    return false;
  }
}

// Eight-pixel tracks, with at least twelve pixels of separation between cards.
export function shortcutRows(height) {
  return Math.max(1, Math.ceil((height + 12) / 8));
}
