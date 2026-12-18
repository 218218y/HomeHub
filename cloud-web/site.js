import { cloudOrigin, gateways } from './site-config.js';
// One address for the home: the site checks "local" (this computer) first and then "remote"
// (the home computer over Tailscale), and frames the first gateway that answers its probe.
// A connection is never moved to the other path by itself once it was established.
const $ = selector => document.querySelector(selector);
const connect = $('#connect');
const header = $('#connection-header');
let frame = $('#gateway');
const emptyFrame = frame.cloneNode();
const direct = $('#direct');
const welcome = $('#welcome');
const status = $('#status');
const diagnostics = $('#diagnostics');
const diagnosticList = $('#diagnostic-list');
const badge = $('#path-badge');
const badgeLabel = $('#path-label');
const menu = $('#path-menu');
const menuSwitch = $('#menu-switch');
const menuReconnect = $('#menu-reconnect');
const menuDirect = $('#menu-direct');
const viaChoices = { auto: $('#via-auto'), local: $('#via-local'), remote: $('#via-remote') };
const banner = $('#lost-banner');
const bannerText = $('#lost-text');
const bannerReconnect = $('#lost-reconnect');
const bannerSwitch = $('#lost-switch');

const paths = ['local', 'remote'].filter(path => typeof gateways[path] === 'string');
const short = { local: 'מקומי', remote: 'מרחוק' };
const named = { local: 'החיבור המקומי', remote: 'החיבור מרחוק' };
const switchTo = { local: 'מעבר לחיבור המקומי', remote: 'מעבר לחיבור מרחוק' };
// A short probe when no permission prompt can be pending; a prompt waits for the user.
const probeTimeout = { local: 1500, remote: 6000 };
const promptTimeout = 60000;
const watchTimeout = 6000;
const readyTimeout = 25000;
const watchInterval = 30000;
const collapseDelay = 4000;
// The first name this browser knows decides; local is usually loopback, remote a private address.
const permissionNames = { local: ['loopback-network', 'local-network-access'], remote: ['local-network', 'local-network-access'] };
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

const storage = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* Private mode: the choice lasts for this visit. */ } },
};
let override = null;
try {
  const requested = new URLSearchParams(location.search).get('via');
  if (requested === 'auto' || paths.includes(requested)) override = requested;
} catch { override = null; }
let attempt;
let everConnected = false;
let collapseTimer;

const preference = () => {
  if (override) return override;
  const stored = storage.get('homehub.via');
  return paths.includes(stored) ? stored : 'auto';
};
const order = via => via === 'auto' ? paths : [via];
const other = path => paths.find(item => item !== path);

async function permission(path) {
  for (const name of permissionNames[path]) {
    try { return (await navigator.permissions.query({ name })).state; } catch { /* Not known to this browser. */ }
  }
  return 'unsupported';
}

/** GET /homehub-probe without credentials: proves the gateway answers this site on this path. */
async function probe(path, timeout, signal) {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => { expired = true; controller.abort(); }, timeout);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort);
  try {
    const response = await fetch(gateways[path] + '/homehub-probe', {
      mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'origin', signal: controller.signal,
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

function setFrame(origin) {
  const next = emptyFrame.cloneNode();
  if (origin) {
    next.setAttribute('allow', ['microphone', 'fullscreen', 'local-network', 'local-network-access', 'loopback-network'].map(feature => feature + ' ' + origin).join('; '));
  }
  // A navigation in the same iframe retains its WindowProxy. A fresh
  // browsing context makes messages queued by an earlier attempt obsolete.
  frame.replaceWith(next);
  frame = next;
  return next;
}

function showDirect() {
  const first = order(preference())[0];
  direct.href = gateways[first] + '/';
  direct.hidden = false;
}

function renderDiagnostics(results) {
  const items = Object.entries(results).filter(([, result]) => result !== 'ok' && result !== 'cancelled').map(([path, result]) => {
    const item = document.createElement('li');
    item.textContent = named[path] + ': ' + (advice[path][result] ?? advice[path].unexpected) + ' ';
    const link = document.createElement('a');
    link.href = gateways[path] + '/';
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'פתיחה בלשונית נפרדת';
    item.append(link);
    return item;
  });
  diagnosticList.replaceChildren(...items);
  diagnostics.hidden = items.length === 0;
}

function closeMenu(restoreFocus) {
  if (menu.hidden) return;
  menu.hidden = true;
  badge.setAttribute('aria-expanded', 'false');
  collapseLater();
  if (restoreFocus) badge.focus();
}
function collapseLater() {
  clearTimeout(collapseTimer);
  collapseTimer = setTimeout(() => { if (menu.hidden) badge.setAttribute('data-collapsed', ''); }, collapseDelay);
}

function release(current) {
  current.controller.abort();
  clearTimeout(current.timer);
  clearTimeout(current.watch);
  if (attempt === current) attempt = undefined;
}

function landing(message, results) {
  setFrame();
  header.hidden = false;
  welcome.hidden = false;
  connect.textContent = 'התחברות לבית';
  status.textContent = message;
  badge.hidden = true;
  banner.hidden = true;
  closeMenu(false);
  clearTimeout(collapseTimer);
  if (results) renderDiagnostics(results);
  else diagnostics.hidden = true;
}

function stop(current, message, results) {
  if (attempt !== current) return;
  release(current);
  landing(message, results);
}

async function start(via, initial) {
  if (attempt) release(attempt);
  const current = attempt = { controller: new AbortController(), ready: false, path: undefined, frame: undefined, timer: undefined, watch: undefined, initial, results: {} };
  landing('', null);
  connect.textContent = 'ביטול חיבור';
  await tryPaths(current, order(via));
}

async function tryPaths(current, list) {
  for (const [index, path] of list.entries()) {
    status.textContent = 'בודק את ' + named[path] + '…';
    const state = await permission(path);
    if (attempt !== current) return;
    if (state === 'prompt') status.textContent = 'אם הדפדפן מבקש גישה לרשת המקומית, אשרו אותה עבור אתר זה (' + named[path] + ').';
    const result = await probe(path, state === 'prompt' ? promptTimeout : probeTimeout[path], current.controller.signal);
    if (attempt !== current) return;
    current.results[path] = result !== 'ok' && state === 'denied' ? 'denied' : result;
    if (result === 'ok') return open(current, path, list.slice(index + 1));
  }
  stop(current, 'לא הצלחנו להתחבר לבית. אפשר לנסות שוב.', current.results);
}

function open(current, path, rest) {
  const origin = gateways[path];
  current.path = path;
  current.frame = setFrame(origin);
  status.textContent = 'פותח את ' + named[path] + '…';
  current.frame.src = origin + '/';
  current.timer = setTimeout(() => {
    if (current.ready || attempt !== current) return;
    current.results[path] = 'notReady';
    // Only the first connection of a visit may continue to the next path on its own.
    if (current.initial && rest.length) {
      current.path = undefined;
      current.frame = setFrame();
      tryPaths(current, rest);
    } else stop(current, 'הממשק לא נטען בזמן. אפשר לנסות שוב.', current.results);
  }, readyTimeout);
}

function connected(current) {
  const path = current.path;
  everConnected = true;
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
  menuDirect.href = gateways[path] + '/';
  watch(current);
}

/** While connected, check the path every 30 seconds; two misses in a row are reported, never acted on. */
function watch(current) {
  let failures = 0;
  const tick = async () => {
    if (attempt !== current) return;
    if (document.visibilityState !== 'hidden') {
      const result = await probe(current.path, watchTimeout, current.controller.signal);
      if (attempt !== current || result === 'cancelled') return;
      failures = result === 'ok' ? 0 : failures + 1;
      if (failures >= 2) {
        bannerText.textContent = named[current.path] + ' לא עונה. ייתכן שהדף לא יתעדכן.';
        banner.hidden = false;
      } else if (failures === 0) banner.hidden = true;
    }
    current.watch = setTimeout(tick, watchInterval);
  };
  current.watch = setTimeout(tick, watchInterval);
}

function updateChoices() {
  const selected = preference();
  for (const [via, choice] of Object.entries(viaChoices)) {
    choice.hidden = via !== 'auto' && !paths.includes(via);
    choice.setAttribute('aria-checked', String(via === selected));
  }
}

function menuItems() {
  return [menuSwitch, menuReconnect, menuDirect, ...Object.values(viaChoices)].filter(item => !item.hidden);
}

if (location.origin !== cloudOrigin || !paths.length) {
  status.textContent = 'כתובת האתר אינה תואמת להגדרות הבנייה. יש לפתוח את הדומיין שהוגדר.';
} else {
  showDirect();
  updateChoices();
  connect.disabled = false;
  status.textContent = 'לחצו על התחברות לבית כדי לפתוח את HomeHub.';
  window.addEventListener('message', event => {
    const current = attempt;
    if (!current || current.ready || !current.path || event.origin !== gateways[current.path] || !current.frame?.contentWindow ||
        event.source !== current.frame.contentWindow) return;
    const data = event.data;
    // A gateway older than the path field is accepted; a different path is not.
    if (data?.type !== 'homehub:gateway-ready' || data.version !== 1 || (data.path !== undefined && data.path !== current.path)) return;
    clearTimeout(current.timer);
    current.ready = true;
    const focusGateway = document.activeElement === connect || document.activeElement === direct;
    welcome.hidden = true;
    header.hidden = true;
    current.frame.hidden = false;
    connected(current);
    if (focusGateway) current.frame.focus();
  });
  connect.addEventListener('click', () => {
    if (attempt && !attempt.ready) return stop(attempt, 'החיבור בוטל. אפשר לנסות שוב.');
    start(preference(), !everConnected);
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
    const index = items.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); closeMenu(true); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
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
    if (!menu.hidden && !menu.contains(event.target) && !badge.contains(event.target)) closeMenu(false);
  });
  const reconnect = path => () => { closeMenu(false); start(path ?? attempt?.path ?? preference(), false); };
  menuSwitch.addEventListener('click', () => attempt?.path && reconnect(other(attempt.path))());
  menuReconnect.addEventListener('click', () => reconnect()());
  menuDirect.addEventListener('click', () => closeMenu(false));
  bannerReconnect.addEventListener('click', () => reconnect()());
  bannerSwitch.addEventListener('click', () => attempt?.path && reconnect(other(attempt.path))());
  for (const [via, choice] of Object.entries(viaChoices)) {
    choice.addEventListener('click', () => {
      storage.set('homehub.via', via);
      override = null;
      updateChoices();
      showDirect();
      closeMenu(true);
    });
  }
  window.addEventListener('pagehide', () => {
    if (attempt && !attempt.ready) stop(attempt, 'החיבור הופסק במעבר מהדף. אפשר להתחבר שוב.');
  });
  // A browser that connected before, with nothing left to ask, connects without a click.
  // Otherwise the first private-network request starts from the user's click.
  (async () => {
    const last = storage.get('homehub.connectedOnce');
    if (!paths.includes(last)) return;
    const list = order(preference());
    const asked = list.includes(last) ? list.slice(0, list.indexOf(last) + 1) : list;
    const states = await Promise.all(asked.map(permission));
    if (!attempt && !everConnected && states.every(state => state !== 'prompt')) start(preference(), true);
  })();
}
