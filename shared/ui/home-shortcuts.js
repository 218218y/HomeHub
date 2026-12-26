// @ts-check
// Browser-local, installation-scoped presentation preference. No names, addresses,
// credentials or device state are shared across ports. Each component owns its list.
export const shortcutLimit = 12;
/** @type {readonly string[]} */
export const shortcutApps = ['camera', 'climate', 'lighting', 'switcher', 'aircare', 'dreame'];
/** @type {(id: unknown) => id is string} */
export const validShortcutId = id => typeof id === 'string' && /^[A-Za-z0-9_:-]{1,96}$/.test(id);
/** @typedef {string | number | undefined} Scope A port, or the name of an application behind the gateway. */

const validPort = (/** @type {Scope} */ port) =>
  /^\d{1,5}$/.test(String(port)) && Number(port) >= 1024 && Number(port) <= 65535;
const cookieKey = (/** @type {Scope} */ port) => `homehub_shortcuts_v1_${port}`;
/** @param {unknown} value @returns {string[]} */
export function parseShortcuts(value) {
  if (typeof value !== 'string' || value.length > 2000) return [];
  try {
    const ids = JSON.parse(decodeURIComponent(value));
    if (!Array.isArray(ids) || ids.length > shortcutLimit || !ids.every(validShortcutId)) return [];
    return [...new Set(ids)];
  } catch {
    return [];
  }
}
// Gateway applications share a port and origin. Use a separate per-app storage key;
// the loopback HTTP cookie contract remains unchanged.
function mountedApp() {
  if (location.protocol !== 'https:') return undefined;
  const id = /^\/apps\/([a-z]+)\//.exec(location.pathname)?.[1];
  return id && shortcutApps.includes(id) ? id : undefined;
}
/** @param {Scope} scope */
function gatewayKey(scope) {
  if (location.protocol !== 'https:' || typeof scope !== 'string' || !shortcutApps.includes(scope)) return undefined;
  if (location.pathname !== '/' && mountedApp() !== scope) return undefined;
  return 'homehub.gateway.shortcuts.v1.' + scope;
}
/** @param {Scope} port @returns {Scope} */
function scopeOf(port) {
  return port === undefined || String(port) === location.port ? (mountedApp() ?? port ?? location.port) : port;
}
/** @param {Scope} [port] @returns {string[]} */
export function readShortcuts(port) {
  port = scopeOf(port);
  const key = gatewayKey(port);
  if (key) {
    try {
      return parseShortcuts(localStorage.getItem(key));
    } catch {
      return [];
    }
  }
  if (!validPort(port)) return [];
  try {
    const prefix = cookieKey(port) + '=';
    return parseShortcuts(
      document.cookie
        .split(';')
        .map(item => item.trim())
        .find(item => item.startsWith(prefix))
        ?.slice(prefix.length),
    );
  } catch {
    return [];
  }
}
// Same-document changes do not emit a native StorageEvent. Other documents
// on the HTTPS origin do; loopback cookie changes still need a polling fallback.
const shortcutChangeEvent = 'homehub:shortcuts-changed';
/** @param {() => void} listener */
export function subscribeShortcutChanges(listener) {
  const storage = (/** @type {StorageEvent} */ event) => {
    if (event.key === null || (typeof event.key === 'string' && event.key.startsWith('homehub.gateway.shortcuts.v1.')))
      listener();
  };
  window.addEventListener(shortcutChangeEvent, listener);
  window.addEventListener('storage', storage);
  return () => {
    window.removeEventListener(shortcutChangeEvent, listener);
    window.removeEventListener('storage', storage);
  };
}
/** @param {Scope} port @param {string} id @param {boolean} selected Whether the choice was saved. */
export function setShortcut(port, id, selected) {
  port = scopeOf(port);
  const key = gatewayKey(port);
  if (
    (!key && (!validPort(port) || location.hostname !== '127.0.0.1')) ||
    !validShortcutId(id) ||
    typeof selected !== 'boolean'
  )
    return false;
  try {
    const current = readShortcuts(port);
    const ids = selected ? [...new Set([...current, id])] : current.filter(item => item !== id);
    if (ids.length > shortcutLimit) return false;
    if (key) localStorage.setItem(key, encodeURIComponent(JSON.stringify(ids)));
    else
      document.cookie = `${cookieKey(port)}=${encodeURIComponent(JSON.stringify(ids))}; Path=/; Max-Age=34560000; SameSite=Strict`;
    const saved = readShortcuts(port).join('\n') === ids.join('\n');
    if (saved && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
      window.dispatchEvent(new Event(shortcutChangeEvent));
    return saved;
  } catch {
    return false;
  }
}
export function shortcutMode() {
  if (typeof window === 'undefined' || window.parent === window) return undefined;
  if (mountedApp()) {
    // Only a real nested device card, not the cloud site's outer application frame.
    try {
      if (
        window.parent.location.origin !== location.origin ||
        window.parent.location.pathname !== '/' ||
        new URLSearchParams(location.search).get('shortcutParent') !== location.origin
      )
        return undefined;
    } catch {
      return undefined;
    }
  } else if (location.hostname !== '127.0.0.1' || location.pathname.startsWith('/apps/')) return undefined;
  const params = new URLSearchParams(location.search);
  const id = params.get('homeShortcut');
  return params.getAll('homeShortcut').length === 1 && validShortcutId(id) ? id : undefined;
}
export function localShortcutSettings() {
  if (typeof window === 'undefined') return false;
  if (mountedApp()) return !shortcutMode();
  return window.parent === window && location.hostname === '127.0.0.1' && !location.pathname.startsWith('/apps/');
}

// Presentation-only message; no device state or command data crosses origins.
export const shortcutSizeMessage = 'homehub:shortcut-size:v1';
/** @param {unknown} value */
export function shortcutParentOrigin(value) {
  if (mountedApp() && value === location.origin) return value;
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value)) return undefined;
  const port = value.split(':').at(-1);
  return validPort(port) ? new URL(value).origin : undefined;
}
/** @param {unknown} data A message of another document. @param {string} id @returns {number | undefined} */
export function readShortcutHeight(data, id) {
  const { type, id: sender, height } = /** @type {{type?: unknown, id?: unknown, height?: unknown}} */ (data ?? {});
  if (
    type !== shortcutSizeMessage ||
    sender !== id ||
    typeof height !== 'number' ||
    !Number.isInteger(height) ||
    height < 40 ||
    height > 1600
  )
    return undefined;
  return height;
}
/**
 * @param {MessageEvent} event @param {Window | null | undefined} source The frame that may send.
 * @param {string} origin @param {string} id
 */
export function readShortcutFrameHeight(event, source, origin, id) {
  if (!source || event.source !== source || event.origin !== origin) return undefined;
  return readShortcutHeight(event.data, id);
}
/** @param {Element} element @returns {() => void} Stops the reports. */
export function observeShortcutSize(element) {
  const id = shortcutMode();
  const origin = shortcutParentOrigin(new URLSearchParams(location.search).get('shortcutParent'));
  if (!id || !origin || !element) return () => {};
  /** @type {number | undefined} */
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
