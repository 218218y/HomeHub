import { gateways, preferredOrder } from './site-config.js';

// The paths to the home, what happened on each of them in this browser, and the question whether one answers.
// Nothing here touches the page. Every choice and memory is kept for this browser only.

/** @typedef {import('./site-config.js').Path} Path */
/** @typedef {'auto' | 'remote-first' | 'local-first' | Path} Via */
/** @typedef {'network' | 'timeout' | 'refused' | 'unexpected' | 'denied' | 'notReady'} Failure */
/** @typedef {{ result?: 'ok' | Failure, at?: number, okAt?: number | undefined }} PathRecord */
/** @typedef {Partial<Record<Path, PathRecord>>} Memory */
/** @typedef {Partial<Record<Path, 'ok' | Failure>>} Results */
/** @typedef {PermissionState | 'unsupported'} Permission */

export const paths = /** @type {Path[]} */ (['local', 'remote']).filter(path => typeof gateways[path] === 'string');
/** @param {Path} path */
export const addressOf = path => gateways[path] ?? '';
// The site's own order; a path the configuration did not order still comes last.
/** @type {Path[]} */
export const siteOrder = [...new Set([...(Array.isArray(preferredOrder) ? preferredOrder : []), ...paths])].filter(
  path => paths.includes(path),
);
// A short probe when no permission prompt can be pending; a prompt waits for the user.
export const probeTimeout = { local: 1500, remote: 6000 };
export const promptTimeout = 60000;
// A path refused by its gateway (this device is not allowed there) is not tried by itself for a day.
const refusalMemory = 86400000;
// The first name this browser knows decides; local is usually loopback, remote a private address.
const permissionNames = {
  local: ['loopback-network', 'local-network-access'],
  remote: ['local-network', 'local-network-access'],
};
/** @type {Set<unknown>} */
const failures = new Set(['network', 'timeout', 'refused', 'unexpected', 'denied', 'notReady']);
/** @type {(result: unknown) => result is Failure} */
export const isFailure = result => failures.has(result);

const storage = {
  /** @param {string} key */
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  /**
   * @param {string} key
   * @param {string} value
   */
  set(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  },
};
// Private browsing or blocked storage: choices last for this visit only, and the menu says so.
/** @type {boolean} */
export let storageWorks;
try {
  localStorage.setItem('homehub.storage-check', '1');
  localStorage.removeItem('homehub.storage-check');
  storageWorks = true;
} catch {
  storageWorks = false;
}
const modes = ['auto', 'remote-first', 'local-first', 'local', 'remote'];
/** @type {(value: unknown) => value is Via} */
const isMode = value => modes.some(mode => mode === value);
/** @param {Via} via */
export const applicable = via =>
  via === 'auto' ||
  (paths.length > 1 && (via === 'remote-first' || via === 'local-first')) ||
  ((via === 'local' || via === 'remote') && paths.includes(via));
/** @type {Via | null} */
let override = null;
/** @type {Via | null} */
let visitChoice = null;
try {
  const requested = new URLSearchParams(location.search).get('via');
  if (isMode(requested) && applicable(requested)) override = requested;
} catch {
  override = null;
}

export const preference = () => {
  if (override) return override;
  const stored = visitChoice ?? storage.get('homehub.via');
  return isMode(stored) && applicable(stored) ? stored : 'auto';
};

/**
 * Keeps a choice for this browser; without storage it lasts for this visit.
 * @param {Via} via
 */
export function keepPreference(via) {
  override = null;
  visitChoice = storage.set('homehub.via', via) ? null : via;
}
/**
 * The paths to try, in order: one path for a fixed choice, otherwise both with the chosen one first.
 * @param {Via} via
 * @returns {Path[]}
 */
export function order(via) {
  if (via === 'local' || via === 'remote') return [via];
  const first = via === 'local-first' ? 'local' : via === 'remote-first' ? 'remote' : siteOrder[0];
  return [...(first ? [first] : []), ...siteOrder.filter(path => path !== first)];
}
/** @param {Path | undefined} path */
export const other = path => paths.find(item => item !== path);

/**
 * homehub.paths: what happened on each path in this browser, without personal data. `result` and
 * `at` are the last probe result and its time; `okAt` is when the path last connected.
 */
export function readMemory() {
  let saved;
  try {
    saved = JSON.parse(storage.get('homehub.paths') ?? 'null');
  } catch {
    saved = null;
  }
  /** @type {Memory} */
  const memory = {};
  for (const path of paths) {
    const entry = saved?.[path];
    if (!entry || typeof entry !== 'object') continue;
    const known = (entry.result === 'ok' || isFailure(entry.result)) && Number.isFinite(entry.at);
    memory[path] = {
      ...(known && { result: entry.result, at: entry.at }),
      ...(Number.isFinite(entry.okAt) && { okAt: entry.okAt }),
    };
  }
  return memory;
}
/**
 * @param {Path} path
 * @param {'ok' | Failure} result
 */
export function remember(path, result, connectedNow = false) {
  if (!paths.includes(path) || (result !== 'ok' && !isFailure(result))) return;
  const memory = readMemory();
  const now = Date.now();
  memory[path] = { result, at: now, okAt: connectedNow ? now : memory[path]?.okAt };
  storage.set('homehub.paths', JSON.stringify(memory));
}
/** @param {Path} path */
export function rememberConnection(path) {
  remember(path, 'ok', true);
  storage.set('homehub.connectedOnce', path);
}
// homehub.connectedOnce predates the per-path memory and still names a path that connected here.
/** @type {(path: Path, memory: Memory) => boolean} */
export const succeeded = (path, memory) =>
  memory[path]?.okAt !== undefined || storage.get('homehub.connectedOnce') === path;

/**
 * @param {Path} path
 * @returns {Promise<Permission>}
 */
export async function permission(path) {
  for (const name of permissionNames[path]) {
    try {
      return (await navigator.permissions.query({ name: /** @type {PermissionName} */ (name) })).state;
    } catch {
      /* Not known to this browser. */
    }
  }
  return 'unsupported';
}

/**
 * Without a click the site never opens a permission prompt, never retries a path whose gateway
 * refused this device in the last day, and skips a path that never connected here and could not
 * be reached the last time (for example a tablet where the local name does not exist). A blocked
 * ('denied') path is still probed: it fails at once and its explanation is shown if nothing connects.
 * @param {Path} path
 * @param {Permission | undefined} state
 * @param {Memory} memory
 */
export function connectsWithoutClick(path, state, memory) {
  if (state === 'prompt') return false;
  const entry = memory[path];
  if (entry?.result === 'refused' && Date.now() - (entry.at ?? 0) < refusalMemory) return false;
  if (!succeeded(path, memory) && (entry?.result === 'network' || entry?.result === 'timeout')) return false;
  return true;
}

/**
 * GET /homehub-probe without credentials: proves the gateway answers this site on this path.
 * @param {Path} path
 * @param {number} timeout
 * @param {AbortSignal} signal
 * @returns {Promise<'ok' | Failure | 'cancelled'>}
 */
export async function probe(path, timeout, signal) {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, timeout);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort);
  try {
    const response = await fetch(addressOf(path) + '/homehub-probe', {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'origin',
      signal: controller.signal,
    });
    if (response.status === 403) return 'refused';
    if (!response.ok) return 'unexpected';
    const body = await response.json();
    return body?.homehub === 1 && body.path === path ? 'ok' : 'unexpected';
  } catch {
    return signal.aborted ? 'cancelled' : expired ? 'timeout' : 'network';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
