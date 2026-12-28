import { cloudOrigin, gateways, preferredOrder, localHome } from './site-config.js';
import { connectionLink, deviceKind } from './remote-desktop.js';
/** @typedef {import('./site-config.js').Path} Path */
/** @typedef {'auto' | 'remote-first' | 'local-first' | Path} Via */
/** @typedef {'network' | 'timeout' | 'refused' | 'unexpected' | 'denied' | 'notReady'} Failure */
/** @typedef {{ result?: 'ok' | Failure, at?: number, okAt?: number | undefined }} PathRecord */
/** @typedef {Partial<Record<Path, PathRecord>>} Memory */
/** @typedef {Partial<Record<Path, 'ok' | Failure>>} Results */
/** @typedef {PermissionState | 'unsupported'} Permission */
/** @typedef {ReturnType<typeof setTimeout> | undefined} Timer */
/**
 * One attempt to connect, from the first probe until it is replaced or fails.
 * @typedef {object} Attempt
 * @property {AbortController} controller
 * @property {boolean} ready
 * @property {Path | undefined} path
 * @property {HTMLIFrameElement | undefined} frame
 * @property {Timer} timer
 * @property {Timer} watch
 * @property {boolean} initial
 * @property {boolean} gesture
 * @property {Path[]} list
 * @property {Results} results
 */
// One address for the home. Each gateway path ("local": this computer, "remote": the home
// computer over Tailscale) is probed in parallel; the preferred one wins when it answers,
// and the other is used when it does not. A connection is never moved to the other path by
// itself once it was established. Every choice made here is kept for this browser only.
/** @param {string} selector */
const $ = selector => /** @type {HTMLElement} */ (document.querySelector(selector));
const shell = $('#homehub-shell');
const connect = /** @type {HTMLButtonElement} */ ($('#connect'));
const header = $('#connection-header');
let frame = $('#gateway');
const template = /** @type {HTMLTemplateElement} */ ($('#gateway-template'));
const emptyFrame = /** @type {HTMLIFrameElement} */ (template.content.firstElementChild);
const direct = /** @type {HTMLAnchorElement} */ ($('#direct'));
const welcome = $('#welcome');
const status = $('#status');
const startingText = $('#starting-text');
const startingCancel = $('#starting-cancel');
const diagnostics = $('#diagnostics');
const diagnosticList = $('#diagnostic-list');
const tryOther = $('#try-other');
const localHelp = $('#local-home');
const tailscaleHelp = $('#tailscale-help');
const tailscaleLink = /** @type {HTMLAnchorElement} */ ($('#open-tailscale'));
const localLink = /** @type {HTMLAnchorElement} */ ($('#local-home-link'));
const badge = $('#path-badge');
const badgeLabel = $('#path-label');
const note = $('#path-note');
const menu = $('#path-menu');
const menuSwitch = $('#menu-switch');
const menuReconnect = $('#menu-reconnect');
const menuDirect = /** @type {HTMLAnchorElement} */ ($('#menu-direct'));
const viaNote = $('#via-note');
/** @type {Record<Via, HTMLElement>} */
const viaChoices = {
  auto: $('#via-auto'),
  'remote-first': $('#via-remote-first'),
  'local-first': $('#via-local-first'),
  local: $('#via-local'),
  remote: $('#via-remote'),
};
const banner = $('#lost-banner');
const bannerText = $('#lost-text');
const bannerReconnect = $('#lost-reconnect');
const bannerSwitch = $('#lost-switch');

const paths = /** @type {Path[]} */ (['local', 'remote']).filter(path => typeof gateways[path] === 'string');
/** @param {Path} path */
const addressOf = path => gateways[path] ?? '';
// The site's own order; a path the configuration did not order still comes last.
/** @type {Path[]} */
const siteOrder = [...new Set([...(Array.isArray(preferredOrder) ? preferredOrder : []), ...paths])].filter(path =>
  paths.includes(path),
);
const short = { local: 'מקומי', remote: 'מרחוק' };
const named = { local: 'החיבור המקומי', remote: 'החיבור מרחוק' };
const switchTo = { local: 'מעבר לחיבור המקומי', remote: 'מעבר לחיבור מרחוק' };
const firstLabel = { local: 'מקומי קודם', remote: 'מרחוק קודם' };
// A short probe when no permission prompt can be pending; a prompt waits for the user.
const probeTimeout = { local: 1500, remote: 6000 };
const promptTimeout = 60000;
// How long an answer of another path waits for a preferred one that has not answered yet.
const preferenceGrace = 1500;
const watchTimeout = 6000;
const readyTimeout = 25000;
const watchInterval = 30000;
const collapseDelay = 4000;
// While a path that connected here before does not answer, the page asks again: often at first,
// because after a restart Tailscale may need a minute or two, and then more rarely.
const waitInterval = 5000;
const longWaitInterval = 30000;
const waitsBeforeLong = 24;
// A path refused by its gateway (this device is not allowed there) is not tried by itself for a day.
const refusalMemory = 86400000;
// The first name this browser knows decides; local is usually loopback, remote a private address.
const permissionNames = {
  local: ['loopback-network', 'local-network-access'],
  remote: ['local-network', 'local-network-access'],
};
/** @type {Record<Path, Record<Failure, string>>} */
const advice = {
  local: {
    network: 'השירות במחשב זה לא ענה. ודאו ש־HomeHub פועל במחשב זה.',
    timeout: 'השירות במחשב זה לא ענה בזמן. ודאו ש־HomeHub פועל במחשב זה.',
    refused: 'השער המקומי סירב לחיבור מדפדפן זה.',
    unexpected: 'השער המקומי ענה בתשובה לא צפויה; ייתכן שגרסת HomeHub במחשב זה ישנה.',
    denied: 'הדפדפן חוסם גישה לרשת המקומית עבור אתר זה. אפשרו אותה בהגדרות האתר ונסו שוב.',
    notReady: 'השער המקומי ענה, אבל ממשק HomeHub לא נטען בזמן.',
  },
  remote: {
    network: 'המחשב בבית לא נגיש. ודאו ש־Tailscale מחובר במכשיר זה ושהמחשב בבית פועל.',
    timeout: 'המחשב בבית לא ענה בזמן. ודאו ש־Tailscale מחובר במכשיר זה ושהמחשב בבית פועל.',
    refused: 'המחשב בבית סירב לחיבור ממכשיר זה. יש להוסיף אותו לרשימת המכשירים המורשים במחשב הבית.',
    unexpected: 'המחשב בבית ענה בתשובה לא צפויה; ייתכן שגרסת HomeHub שם ישנה.',
    denied: 'הדפדפן חוסם גישה לרשת המקומית עבור אתר זה. אפשרו אותה בהגדרות האתר ונסו שוב.',
    notReady: 'המחשב בבית ענה, אבל ממשק HomeHub לא נטען בזמן.',
  },
};
/** @type {Set<unknown>} */
const failures = new Set(['network', 'timeout', 'refused', 'unexpected', 'denied', 'notReady']);
/** @type {(result: unknown) => result is Failure} */
const isFailure = result => failures.has(result);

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
let storageWorks;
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
const applicable = via =>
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
/** @type {Attempt | undefined} */
let attempt;
let everConnected = false;
/** @type {{ timer: Timer, look: () => void } | undefined} */
let waiting;
/** @type {Timer} */
let collapseTimer;
/** @type {Timer} */
let noteTimer;

const preference = () => {
  if (override) return override;
  const stored = visitChoice ?? storage.get('homehub.via');
  return isMode(stored) && applicable(stored) ? stored : 'auto';
};
/**
 * The paths to try, in order: one path for a fixed choice, otherwise both with the chosen one first.
 * @param {Via} via
 * @returns {Path[]}
 */
function order(via) {
  if (via === 'local' || via === 'remote') return [via];
  const first = via === 'local-first' ? 'local' : via === 'remote-first' ? 'remote' : siteOrder[0];
  return [...(first ? [first] : []), ...siteOrder.filter(path => path !== first)];
}
/** @param {Path | undefined} path */
const other = path => paths.find(item => item !== path);

/**
 * homehub.paths: what happened on each path in this browser, without personal data. `result` and
 * `at` are the last probe result and its time; `okAt` is when the path last connected.
 */
function readMemory() {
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
function remember(path, result, connectedNow = false) {
  if (!paths.includes(path) || (result !== 'ok' && !isFailure(result))) return;
  const memory = readMemory();
  const now = Date.now();
  memory[path] = { result, at: now, okAt: connectedNow ? now : memory[path]?.okAt };
  storage.set('homehub.paths', JSON.stringify(memory));
}
// homehub.connectedOnce predates the per-path memory and still names a path that connected here.
/** @type {(path: Path, memory: Memory) => boolean} */
const succeeded = (path, memory) => memory[path]?.okAt !== undefined || storage.get('homehub.connectedOnce') === path;

/**
 * @param {Path} path
 * @returns {Promise<Permission>}
 */
async function permission(path) {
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
function connectsWithoutClick(path, state, memory) {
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
async function probe(path, timeout, signal) {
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

/** @param {HTMLElement} next */
function replaceFrame(next) {
  // A navigation in the same iframe retains its WindowProxy. A fresh
  // browsing context makes messages queued by an earlier attempt obsolete.
  frame.replaceWith(next);
  frame = next;
}
function clearFrame() {
  const next = document.createElement('div');
  next.id = 'gateway';
  next.hidden = true;
  replaceFrame(next);
}
/** @param {string} origin */
function setFrame(origin) {
  const next = /** @type {HTMLIFrameElement} */ (emptyFrame.cloneNode());
  // The sandbox preserves the gateway's cross-origin identity and cookies.
  // Never insert an initial about:blank iframe belonging to this origin.
  next.src = origin + '/';
  next.setAttribute(
    'allow',
    ['microphone', 'fullscreen', 'local-network', 'local-network-access', 'loopback-network']
      .map(feature => feature + ' ' + origin)
      .join('; '),
  );
  replaceFrame(next);
  return next;
}

/**
 * starting (before the script decides) → connecting (by itself) or landing (the welcome) → connected.
 * @param {'connecting' | 'landing' | 'connected'} name
 */
function phase(name) {
  shell.setAttribute('data-phase', name);
}
/** @param {string} text */
function say(text) {
  status.textContent = text;
  startingText.textContent = text || 'מתחבר לבית…';
}

function showDirect() {
  const [first] = order(preference());
  if (first) direct.href = addressOf(first) + '/';
  direct.hidden = false;
}

// The computer that the remote path leads to is the one whose screen the home page offers.
const homeComputer = gateways.remote ? new URL(gateways.remote).hostname : null;

// HomeHub runs on Windows computers only; a phone or tablet is never offered the local address.
const device = deviceKind(navigator);
// Opens the Tailscale application, or its page in the store when it does not accept links or is missing.
const tailscaleApp = 'intent://navigate/#Intent;scheme=tailscale;package=com.tailscale.ipn;end';

/** @param {Failure | 'ok' | undefined} result */
const unreachable = result => result === 'network' || result === 'timeout';

/**
 * One line per failed path, in the order the paths were tried.
 * @param {Results} results
 * @param {Path[] | undefined} tried
 */
function renderDiagnostics(results, tried) {
  const failed = [...new Set([...(tried ?? []), ...paths])].filter(path => isFailure(results[path]));
  const items = failed.map(path => {
    const result = results[path];
    const item = document.createElement('li');
    item.textContent = named[path] + ': ' + advice[path][isFailure(result) ? result : 'unexpected'] + ' ';
    const link = document.createElement('a');
    link.href = addressOf(path) + '/';
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'פתיחה בלשונית נפרדת';
    item.append(link);
    return item;
  });
  diagnosticList.replaceChildren(...items);
  diagnostics.hidden = items.length === 0;
  localHelp.hidden = device !== 'windows' || typeof localHome !== 'string';
  if (!localHelp.hidden) localLink.href = localHome;
  tailscaleHelp.hidden = device !== 'android' || !unreachable(results.remote);
  if (!tailscaleHelp.hidden) tailscaleLink.href = tailscaleApp;
}

/** @param {boolean} restoreFocus */
function closeMenu(restoreFocus) {
  if (menu.hidden) return;
  menu.hidden = true;
  badge.setAttribute('aria-expanded', 'false');
  collapseLater();
  if (restoreFocus) badge.focus();
}
function collapseLater() {
  clearTimeout(collapseTimer);
  collapseTimer = setTimeout(() => {
    if (menu.hidden) badge.setAttribute('data-collapsed', '');
  }, collapseDelay);
}
/** @param {string} text */
function showNote(text) {
  clearTimeout(noteTimer);
  note.textContent = text;
  note.hidden = false;
  noteTimer = setTimeout(() => {
    note.hidden = true;
  }, collapseDelay);
}

/** @param {Attempt} current */
function release(current) {
  current.controller.abort();
  clearTimeout(current.timer);
  clearTimeout(current.watch);
  if (attempt === current) attempt = undefined;
}

/**
 * @param {string} message
 * @param {Results | null} results
 * @param {Path[]} [tried]
 */
function landing(message, results, tried) {
  stopWaiting();
  clearFrame();
  phase('landing');
  header.hidden = false;
  welcome.hidden = false;
  connect.textContent = 'התחברות לבית';
  say(message);
  badge.hidden = true;
  banner.hidden = true;
  closeMenu(false);
  clearTimeout(collapseTimer);
  if (results) renderDiagnostics(results, tried);
  else diagnostics.hidden = tailscaleHelp.hidden = true;
  // A fixed path that failed: offer the other one once, without changing the saved choice.
  const alternative = tried?.length === 1 && results && other(tried[0]);
  tryOther.hidden = !alternative;
  if (alternative) {
    tryOther.textContent = 'ניסיון חד־פעמי דרך ' + named[alternative];
    tryOther.dataset.path = alternative;
  }
}

/**
 * @param {Attempt} current
 * @param {string} message
 * @param {Results | null} [results]
 */
function stop(current, message, results) {
  if (attempt !== current) return;
  release(current);
  landing(message, results ?? null, current.list);
}

function stopWaiting() {
  clearTimeout(waiting?.timer);
  waiting = undefined;
}

/**
 * The home could not be reached. Keep asking the paths that connected in this browser before, and
 * connect once one of them answers. The page asks only while it is visible, and at once when it
 * is shown again or the network returns.
 * @param {Path[]} list
 * @param {Results} results
 */
function waitForHome(list, results) {
  const memory = readMemory();
  const missing = list.filter(path => unreachable(results[path]) && succeeded(path, memory));
  if (!missing.length) return;
  let looks = 0;
  let looking = false;
  const look = async () => {
    if (waiting !== current || looking || document.visibilityState === 'hidden') return;
    looking = true;
    clearTimeout(current.timer);
    const answers = await Promise.all(
      missing.map(
        async path =>
          (await permission(path)) !== 'prompt' &&
          (await probe(path, probeTimeout[path], new AbortController().signal)) === 'ok',
      ),
    );
    looking = false;
    if (waiting !== current) return;
    if (answers.includes(true)) return void start({ list, gesture: false, initial: !everConnected });
    current.timer = setTimeout(look, ++looks < waitsBeforeLong ? waitInterval : longWaitInterval);
  };
  /** @type {NonNullable<typeof waiting>} */
  const current = { look: () => void look(), timer: setTimeout(look, waitInterval) };
  waiting = current;
  say(status.textContent + ' הדף ממשיך לבדוק, ויתחבר מעצמו כשהבית יענה.');
}

/**
 * Connects along `list` (in order of preference). `gesture` is a click: only then may a
 * permission prompt open. `initial` (the first connection of a visit) may continue to the
 * next path when the chosen gateway answers but its interface never becomes ready.
 * @param {Pick<Attempt, 'list' | 'gesture' | 'initial'>} request
 */
async function start({ list, gesture, initial }) {
  if (attempt) release(attempt);
  stopWaiting();
  /** @type {Attempt} */
  const current = (attempt = {
    controller: new AbortController(),
    ready: false,
    path: undefined,
    frame: undefined,
    timer: undefined,
    watch: undefined,
    initial,
    gesture,
    list,
    results: {},
  });
  if (gesture) {
    landing('', null);
    connect.textContent = 'ביטול חיבור';
  } else {
    phase('connecting');
    say('');
  }
  await choose(current, list);
}

/**
 * @param {Attempt} current
 * @param {Path[]} list
 */
async function choose(current, list) {
  /** @type {Partial<Record<Path, Permission>>} */
  const states = Object.fromEntries(await Promise.all(list.map(async path => [path, await permission(path)])));
  if (attempt !== current) return;
  const memory = readMemory();
  const candidates = current.gesture ? list : list.filter(path => connectsWithoutClick(path, states[path], memory));
  const race = new AbortController();
  const cancel = () => race.abort();
  current.controller.signal.addEventListener('abort', cancel);
  /** @type {Results} */
  const outcome = {};
  const started = new Set();
  /** @type {Timer} */
  let graceTimer;
  let graceOver = false;
  let finished = false;
  /** @type {Path | undefined} */
  const chosen = await new Promise(resolve => {
    /** @param {Path | undefined} path */
    const finish = path => {
      if (finished) return;
      finished = true;
      clearTimeout(graceTimer);
      resolve(path);
    };
    /** @param {Path} path */
    const launch = path => {
      started.add(path);
      const prompting = states[path] === 'prompt';
      say(
        prompting
          ? 'אם הדפדפן מבקש גישה לרשת המקומית, אשרו אותה עבור אתר זה (' + named[path] + ').'
          : 'בודק את ' +
              candidates
                .filter(item => states[item] !== 'prompt')
                .map(item => named[item])
                .join(' ואת ') +
              '…',
      );
      void probe(path, prompting ? promptTimeout : probeTimeout[path], race.signal).then(result => {
        if (result === 'cancelled' || attempt !== current) return finish(undefined);
        const seen = result !== 'ok' && states[path] === 'denied' ? 'denied' : result;
        outcome[path] = seen;
        remember(path, seen);
        decide();
      });
    };
    // The first path without an answer decides: it wins when it answers, and a later path that
    // already answered waits for it only `preferenceGrace`. A path waiting on a permission prompt
    // after a click is the person's question on screen, so its answer is awaited.
    const decide = () => {
      if (finished) return;
      if (attempt !== current) return finish(undefined);
      for (const [index, path] of candidates.entries()) {
        if (outcome[path] === 'ok') return finish(path);
        if (path in outcome) continue;
        // A path that needs a permission prompt starts only when every path before it failed.
        if (!started.has(path)) launch(path);
        const answered = candidates.slice(index + 1).find(item => outcome[item] === 'ok');
        if (answered && states[path] !== 'prompt') {
          if (graceOver) return finish(answered);
          graceTimer ??= setTimeout(() => {
            graceOver = true;
            decide();
          }, preferenceGrace);
        }
        return;
      }
      finish(undefined);
    };
    for (const path of candidates) if (states[path] !== 'prompt') launch(path);
    decide();
  });
  race.abort();
  current.controller.signal.removeEventListener('abort', cancel);
  if (attempt !== current) return;
  Object.assign(current.results, outcome);
  if (!chosen) {
    stop(
      current,
      current.gesture ? 'לא הצלחנו להתחבר לבית. אפשר לנסות שוב.' : 'החיבור האוטומטי לא הצליח. אפשר לנסות שוב.',
      current.results,
    );
    return waitForHome(current.list, current.results);
  }
  // If the chosen interface never becomes ready, the first connection may still try the others.
  open(
    current,
    chosen,
    candidates.filter(path => path !== chosen && !isFailure(outcome[path])),
  );
}

/**
 * @param {Attempt} current
 * @param {Path} path
 * @param {Path[]} rest
 */
function open(current, path, rest) {
  current.path = path;
  current.frame = setFrame(addressOf(path));
  say('פותח את ' + named[path] + '…');
  current.timer = setTimeout(() => {
    if (current.ready || attempt !== current) return;
    current.results[path] = 'notReady';
    remember(path, 'notReady');
    // Only the first connection of a visit may continue to the next path on its own.
    if (current.initial && rest.length) {
      current.path = undefined;
      clearFrame();
      current.frame = undefined;
      void choose(current, rest);
    } else stop(current, 'הממשק לא נטען בזמן. אפשר לנסות שוב.', current.results);
  }, readyTimeout);
}

/**
 * @param {Attempt} current
 * @param {Path} path
 */
function connected(current, path) {
  everConnected = true;
  phase('connected');
  remember(path, 'ok', true);
  storage.set('homehub.connectedOnce', path);
  badgeLabel.textContent = short[path];
  badge.setAttribute('data-path', path);
  badge.setAttribute('aria-label', 'נתיב החיבור: ' + named[path] + '. אפשרויות חיבור');
  badge.setAttribute('title', named[path]);
  badge.removeAttribute('data-collapsed');
  badge.hidden = false;
  collapseLater();
  const alternative = other(path);
  menuSwitch.hidden = !alternative;
  if (alternative) menuSwitch.textContent = switchTo[alternative];
  bannerSwitch.hidden = !alternative;
  if (alternative) bannerSwitch.textContent = switchTo[alternative];
  menuDirect.href = addressOf(path) + '/';
  watch(current, path);
}

/**
 * While connected, check the path every 30 seconds; two misses in a row are reported, never acted on.
 * @param {Attempt} current
 * @param {Path} path
 */
function watch(current, path) {
  let misses = 0;
  const tick = async () => {
    if (attempt !== current) return;
    if (document.visibilityState !== 'hidden') {
      const result = await probe(path, watchTimeout, current.controller.signal);
      if (attempt !== current || result === 'cancelled') return;
      misses = result === 'ok' ? 0 : misses + 1;
      if (misses >= 2) {
        bannerText.textContent = named[path] + ' לא עונה. ייתכן שהדף לא יתעדכן.';
        banner.hidden = false;
      } else if (misses === 0) banner.hidden = true;
    }
    current.watch = setTimeout(tick, watchInterval);
  };
  current.watch = setTimeout(tick, watchInterval);
}

/**
 * Saves a choice for this browser; without storage it lasts for this visit.
 * @param {Via} via
 */
function choosePreference(via) {
  override = null;
  if (storage.set('homehub.via', via)) visitChoice = null;
  else visitChoice = via;
  updateChoices();
  showDirect();
}

const choices = () => /** @type {[Via, HTMLElement][]} */ (Object.entries(viaChoices));
function updateChoices() {
  const selected = preference();
  const [first] = siteOrder;
  if (first) viaChoices.auto.textContent = 'אוטומטי (' + firstLabel[first] + ')';
  for (const [via, choice] of choices()) {
    choice.hidden = via !== 'auto' && !applicable(via);
    choice.setAttribute('aria-checked', String(via === selected));
  }
  viaNote.hidden = storageWorks;
}

function menuItems() {
  return [menuSwitch, menuReconnect, menuDirect, ...Object.values(viaChoices)].filter(item => !item.hidden);
}

if (location.origin !== cloudOrigin || !paths.length) {
  landing('כתובת האתר אינה תואמת להגדרות הבנייה. יש לפתוח את הדומיין שהוגדר.', null);
  connect.disabled = true;
} else {
  showDirect();
  updateChoices();
  connect.disabled = false;
  window.addEventListener('message', event => {
    const current = attempt;
    if (
      !current ||
      !current.path ||
      event.origin !== gateways[current.path] ||
      !current.frame?.contentWindow ||
      event.source !== current.frame.contentWindow
    )
      return;
    const data = event.data;
    // The page may only ask. The computer and the link are the site's own.
    if (data?.type === 'homehub:remote-desktop' && data.version === 1) {
      if (current.ready && homeComputer && navigator.userActivation?.isActive !== false)
        location.href = connectionLink(homeComputer, device);
      return;
    }
    // A gateway older than the path field is accepted; a different path is not.
    if (
      data?.type !== 'homehub:gateway-ready' ||
      data.version !== 1 ||
      (data.path !== undefined && data.path !== current.path)
    )
      return;
    // Sent for every load of the home page, also after a return from an application.
    if (homeComputer)
      current.frame.contentWindow.postMessage(
        { type: 'homehub:home-computer', version: 1, name: homeComputer },
        event.origin,
      );
    if (current.ready) return;
    clearTimeout(current.timer);
    current.ready = true;
    const focusGateway =
      document.activeElement === connect ||
      document.activeElement === direct ||
      document.activeElement === startingCancel;
    welcome.hidden = true;
    header.hidden = true;
    current.frame.hidden = false;
    connected(current, current.path);
    if (focusGateway) current.frame.focus();
  });
  connect.addEventListener('click', () => {
    if (attempt && !attempt.ready) return stop(attempt, 'החיבור בוטל. אפשר לנסות שוב.');
    void start({ list: order(preference()), gesture: true, initial: !everConnected });
  });
  startingCancel.addEventListener('click', () => {
    if (attempt && !attempt.ready) stop(attempt, 'החיבור האוטומטי בוטל. אפשר להתחבר בלחיצה.');
  });
  tryOther.addEventListener('click', () => {
    const path = paths.find(item => item === tryOther.dataset.path);
    if (path) void start({ list: [path], gesture: true, initial: false });
  });
  badge.addEventListener('click', () => {
    if (!menu.hidden) return closeMenu(false);
    clearTimeout(collapseTimer);
    badge.removeAttribute('data-collapsed');
    updateChoices();
    menu.hidden = false;
    badge.setAttribute('aria-expanded', 'true');
    menuItems()[0]?.focus();
  });
  menu.addEventListener('keydown', event => {
    const items = menuItems();
    const index = items.findIndex(item => item === document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
    }
  });
  // Focus that moves into the gateway frame blurs this window; the menu closes with it.
  window.addEventListener('blur', () => closeMenu(false));
  document.addEventListener('pointerdown', event => {
    const target = /** @type {Node} */ (event.target);
    if (!menu.hidden && !menu.contains(target) && !badge.contains(target)) closeMenu(false);
  });
  const reconnect = () => {
    closeMenu(false);
    void start({ list: attempt?.path ? [attempt.path] : order(preference()), gesture: true, initial: false });
  };
  // A manual switch is this device's choice from now on: the other path first, with a fallback.
  const switchPath = () => {
    const path = attempt?.path && other(attempt.path);
    if (!path) return;
    closeMenu(false);
    choosePreference(path === 'local' ? 'local-first' : 'remote-first');
    showNote(storageWorks ? 'נשמר למכשיר זה: ' + firstLabel[path] : 'הבחירה תחול עד סגירת הדף');
    void start({ list: [path], gesture: true, initial: false });
  };
  menuSwitch.addEventListener('click', switchPath);
  menuReconnect.addEventListener('click', reconnect);
  menuDirect.addEventListener('click', () => closeMenu(false));
  bannerReconnect.addEventListener('click', reconnect);
  bannerSwitch.addEventListener('click', switchPath);
  for (const [via, choice] of choices()) {
    choice.addEventListener('click', () => {
      choosePreference(via);
      closeMenu(true);
      showNote(storageWorks ? 'נשמר למכשיר זה' : 'הבחירה תחול עד סגירת הדף');
    });
  }
  document.addEventListener('visibilitychange', () => waiting?.look());
  window.addEventListener('online', () => waiting?.look());
  window.addEventListener('pagehide', () => {
    if (attempt && !attempt.ready) stop(attempt, 'החיבור הופסק במעבר מהדף. אפשר להתחבר שוב.');
  });
  // A browser that connected here before connects without a click, along every path that can be
  // tried without a permission prompt. A first visit, or one with no such path, shows the welcome.
  const memory = readMemory();
  const welcomeText = 'לחצו על התחברות לבית כדי לפתוח את HomeHub.';
  if (!paths.some(path => succeeded(path, memory))) landing(welcomeText, null);
  else
    void (async () => {
      const list = order(preference());
      const states = await Promise.all(list.map(permission));
      if (attempt || everConnected) return;
      if (list.some((path, index) => connectsWithoutClick(path, states[index], memory)))
        void start({ list, gesture: false, initial: true });
      else landing(welcomeText, null);
    })();
}
