// Browser-local, installation-scoped presentation preference. No names, addresses,
// credentials or device state are shared across ports. Each component owns its list.
export const shortcutLimit = 12;
export const shortcutApps = ['camera', 'climate', 'lighting', 'switcher', 'aircare', 'dreame'];
export const validShortcutId = id => typeof id === 'string' && /^[A-Za-z0-9_:-]{1,96}$/.test(id);
const validPort = port => /^\d{1,5}$/.test(String(port)) && Number(port) >= 1024 && Number(port) <= 65535;
const cookieKey = port => `homehub_shortcuts_v1_${port}`;
export function parseShortcuts(value) {
  if (typeof value !== 'string' || value.length > 2000) return [];
  try {
    const ids = JSON.parse(decodeURIComponent(value));
    if (!Array.isArray(ids) || ids.length > shortcutLimit || !ids.every(validShortcutId)) return [];
    return [...new Set(ids)];
  } catch { return []; }
}
export function readShortcuts(port = location.port) {
  if (!validPort(port)) return [];
  try {
    const prefix = cookieKey(port) + '=';
    return parseShortcuts(document.cookie.split(';').map(item => item.trim()).find(item => item.startsWith(prefix))?.slice(prefix.length));
  } catch { return []; }
}
export function setShortcut(port, id, selected) {
  if (!validPort(port) || !validShortcutId(id) || typeof selected !== 'boolean' || location.hostname !== '127.0.0.1') return false;
  try {
    const current = readShortcuts(port);
    const ids = selected ? [...new Set([...current, id])] : current.filter(item => item !== id);
    if (ids.length > shortcutLimit) return false;
    document.cookie = `${cookieKey(port)}=${encodeURIComponent(JSON.stringify(ids))}; Path=/; Max-Age=34560000; SameSite=Strict`;
    return readShortcuts(port).join('\n') === ids.join('\n');
  } catch { return false; }
}
export function shortcutMode() {
  if (typeof window === 'undefined' || window.parent === window || location.hostname !== '127.0.0.1' || location.pathname.startsWith('/apps/')) return undefined;
  const params = new URLSearchParams(location.search);
  const id = params.get('homeShortcut');
  return params.getAll('homeShortcut').length === 1 && validShortcutId(id) ? id : undefined;
}
export function localShortcutSettings() {
  return typeof window !== 'undefined' && window.parent === window && location.hostname === '127.0.0.1' && !location.pathname.startsWith('/apps/');
}

// Presentation-only message; no device state or command data crosses origins.
export const shortcutSizeMessage = 'homehub:shortcut-size:v1';
export function shortcutParentOrigin(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value)) return undefined;
  const port = value.split(':').at(-1);
  return validPort(port) ? new URL(value).origin : undefined;
}
export function readShortcutHeight(data, id) {
  if (!data || data.type !== shortcutSizeMessage || data.id !== id ||
      !Number.isInteger(data.height) || data.height < 40 || data.height > 1600) return undefined;
  return data.height;
}
export function readShortcutFrameHeight(event, source, origin, id) {
  if (!source || event.source !== source || event.origin !== origin) return undefined;
  return readShortcutHeight(event.data, id);
}
export function observeShortcutSize(element) {
  const id = shortcutMode();
  const origin = shortcutParentOrigin(new URLSearchParams(location.search).get('shortcutParent'));
  if (!id || !origin || !element) return () => {};
  let last;
  const send = () => {
    const height = Math.ceil(element.getBoundingClientRect().height);
    if (height === last || readShortcutHeight({ type: shortcutSizeMessage, id, height }, id) === undefined) return;
    last = height;
    window.parent.postMessage({ type: shortcutSizeMessage, id, height }, origin);
  };
  const observer = new ResizeObserver(send);
  observer.observe(element);
  send();
  return () => observer.disconnect();
}
